/* Lab: back-of-the-envelope estimation calculator. */
(function () {
  "use strict";

  /* ---------- pure core (no DOM) ---------- */

  /* Parse "200M", "1.5k", "3e6", "10,000", "2B" -> number. Returns NaN when invalid. */
  function parseQty(text) {
    if (typeof text === "number") return text;
    var s = String(text || "").trim().replace(/,/g, "").replace(/_/g, "");
    if (!s) return NaN;
    var m = /^([-+]?\d*\.?\d+(?:e[-+]?\d+)?)\s*([kmbt])?$/i.exec(s);
    if (!m) return NaN;
    var mult = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[(m[2] || "").toLowerCase()] || 1;
    return parseFloat(m[1]) * mult;
  }

  var DAYS_PER_YEAR = 365;

  function compute(p) {
    var spd = p.secondsPerDay;
    var writesPerDay = p.dau * p.writesPerUser;
    var readsPerDay = p.dau * p.readsPerUser;
    var avgW = writesPerDay / spd, avgR = readsPerDay / spd;
    var peakW = avgW * p.peakFactor, peakR = avgR * p.peakFactor;
    var storagePerDay = writesPerDay * p.writeBytes;
    var storagePerYear = storagePerDay * DAYS_PER_YEAR;
    var storageTotal = storagePerYear * p.retentionYears;
    var storageReplicated = storageTotal * p.replication;
    var ingress = avgW * p.writeBytes, egress = avgR * p.readBytes;
    var readBytesPerDay = readsPerDay * p.readBytes;
    var cacheBytes = p.hotFraction * readBytesPerDay;
    return {
      writesPerDay: writesPerDay, readsPerDay: readsPerDay,
      ratio: p.writesPerUser > 0 ? p.readsPerUser / p.writesPerUser : Infinity,
      avgW: avgW, avgR: avgR, peakW: peakW, peakR: peakR,
      storagePerDay: storagePerDay, storagePerYear: storagePerYear,
      storageTotal: storageTotal, storageReplicated: storageReplicated,
      ingress: ingress, ingressPeak: ingress * p.peakFactor,
      egress: egress, egressPeak: egress * p.peakFactor,
      readBytesPerDay: readBytesPerDay, cacheBytes: cacheBytes,
      appServers: Math.max(1, Math.ceil((peakR + peakW) / p.serverQps)),
      storageNodes: Math.max(1, Math.ceil(storageReplicated / (p.nodeStorageTB * 1e12))),
      cacheNodes: Math.max(1, Math.ceil(cacheBytes / (p.cacheNodeGB * 1e9)))
    };
  }

  var PRESETS = {
    "Twitter-like": {
      dau: "200M", readsPerUser: "20", writesPerUser: "2", writeBytes: "1000", readBytes: "20000",
      retentionYears: "10", replication: "3", peakFactor: "3", hotFraction: "0.2",
      serverQps: "5000", nodeStorageTB: "10", cacheNodeGB: "256",
      note: "Read = one timeline page (~20 posts, ~20 KB of text and metadata; media is served by a CDN). Write = one post (~1 KB)."
    },
    "Chat app": {
      dau: "100M", readsPerUser: "100", writesPerUser: "40", writeBytes: "200", readBytes: "200",
      retentionYears: "5", replication: "3", peakFactor: "3", hotFraction: "0.1",
      serverQps: "10000", nodeStorageTB: "10", cacheNodeGB: "256",
      note: "Write = one message sent (~200 B with metadata). Read = one message delivered or fetched; group chats make reads exceed writes."
    },
    "Video platform": {
      dau: "50M", readsPerUser: "5", writesPerUser: "0.002", writeBytes: "500000000", readBytes: "100000000",
      retentionYears: "10", replication: "3", peakFactor: "2", hotFraction: "0.05",
      serverQps: "1000", nodeStorageTB: "20", cacheNodeGB: "2000",
      note: "Read = one view (~7 min at ~2 Mbps ≈ 100 MB). Write = one upload stored as several renditions (~500 MB). Cache here means CDN edge storage, not RAM."
    },
    "URL shortener": {
      dau: "100M", readsPerUser: "10", writesPerUser: "0.1", writeBytes: "500", readBytes: "500",
      retentionYears: "5", replication: "3", peakFactor: "3", hotFraction: "0.2",
      serverQps: "20000", nodeStorageTB: "10", cacheNodeGB: "64",
      note: "Write = one new short link (~500 B row). Read = one redirect (~500 B response). 100:1 read:write."
    }
  };

  var core = { parseQty: parseQty, compute: compute, PRESETS: PRESETS };
  if (typeof module === "object" && module && module.exports) module.exports = core;
  if (typeof document === "undefined" || typeof window === "undefined" || !window.SDLab) return;

  /* ---------- UI ---------- */
  var L = window.SDLab;
  var ID = "lab-estimation-calculator";

  L.injectStyle("sd-style-" + ID, [
    "#" + ID + " .ec-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:.5rem .9rem;margin-bottom:.8rem}",
    "#" + ID + " .ec-field{display:flex;flex-direction:column;gap:.15rem}",
    "#" + ID + " .ec-field span{font-size:.66rem;opacity:.85}",
    "#" + ID + " .ec-field input{width:100%;box-sizing:border-box}",
    "#" + ID + " .ec-field input.ec-invalid{border-color:#c62828;outline:1px solid #c62828}",
    "#" + ID + " .ec-field small{font-size:.6rem;opacity:.65;font-family:var(--md-code-font-family)}",
    "#" + ID + " .ec-note{font-size:.66rem;opacity:.85;margin:.2rem 0 .6rem}",
    "#" + ID + " .ec-formula{font-family:var(--md-code-font-family);font-size:.62rem;opacity:.85}",
    "#" + ID + " .ec-value{font-family:var(--md-code-font-family);font-weight:700;white-space:nowrap}",
    "#" + ID + " .ec-section td{font-weight:700;background:var(--md-default-fg-color--lightest)}",
    "#" + ID + " .ec-tablewrap{overflow-x:auto}"
  ].join("\n"));

  var FIELDS = [
    ["dau", "Daily active users (DAU)", "e.g. 200M, 5k, 1.2B"],
    ["readsPerUser", "Reads per user per day", ""],
    ["writesPerUser", "Writes per user per day", ""],
    ["writeBytes", "Bytes stored per write", "payload incl. metadata"],
    ["readBytes", "Bytes returned per read", "response size"],
    ["retentionYears", "Retention (years)", ""],
    ["replication", "Replication factor", "copies of each byte"],
    ["peakFactor", "Peak-to-average factor", "typically 2–3"],
    ["hotFraction", "Cache hot fraction (0–1)", "share of a day's read bytes"],
    ["serverQps", "QPS one app server handles", "peak reads + writes"],
    ["nodeStorageTB", "Usable TB per storage node", ""],
    ["cacheNodeGB", "Usable GB per cache node", ""]
  ];

  L.onReady(ID, function (root) {
    var inputs = {};
    var useShortcut = false;

    var presetBar = L.el("div", { class: "sd-controls", role: "group", "aria-label": "Presets" },
      [L.el("span", { text: "Presets:" })].concat(Object.keys(PRESETS).map(function (name) {
        return L.button(name, function () { applyPreset(name); }, "sd-secondary");
      })));
    var note = L.el("p", { class: "ec-note" });

    var form = L.el("div", { class: "ec-form" });
    FIELDS.forEach(function (f) {
      var input = L.el("input", { type: "text", inputmode: "decimal", "aria-label": f[1], oninput: update });
      var parsed = L.el("small");
      inputs[f[0]] = { input: input, parsed: parsed };
      form.appendChild(L.el("label", { class: "ec-field" }, [L.el("span", { text: f[1] + (f[2] ? " (" + f[2] + ")" : "") }), input, parsed]));
    });

    var shortcut = L.el("input", { type: "checkbox", onchange: function () { useShortcut = shortcut.checked; update(); } });
    var shortcutLabel = L.el("label", {}, [shortcut, " Use 1 day ≈ 10⁵ s (interview shortcut) instead of 86,400 s"]);

    var summary = L.el("div", { class: "sd-grid", "aria-live": "polite" });
    var table = L.el("table", { class: "sd-table" });

    root.appendChild(presetBar);
    root.appendChild(note);
    root.appendChild(form);
    root.appendChild(L.el("div", { class: "sd-controls" }, [shortcutLabel]));
    root.appendChild(summary);
    root.appendChild(L.el("div", { class: "ec-tablewrap" }, [table]));

    function applyPreset(name) {
      var p = PRESETS[name];
      FIELDS.forEach(function (f) { inputs[f[0]].input.value = p[f[0]]; });
      note.textContent = name + ": " + p.note + " These are illustrative assumptions, not measured figures for any company.";
      update();
    }

    function n(x) {
      if (x !== 0 && Math.abs(x) < 1) return Number(x.toPrecision(3)).toString();
      return L.fmt(x, 2);
    }
    function bps(bytesPerSec) {
      return L.fmtBytes(bytesPerSec) + "/s (" + L.fmt(bytesPerSec * 8 / 1e9, 2) + " Gbps)";
    }
    function stat(label, value) {
      return L.el("div", { class: "sd-stat" }, [
        L.el("div", { class: "sd-stat-label", text: label }),
        L.el("div", { class: "sd-stat-value", text: value })
      ]);
    }

    function update() {
      var p = {}, ok = true;
      FIELDS.forEach(function (f) {
        var v = parseQty(inputs[f[0]].input.value);
        var bad = !(isFinite(v) && v >= 0) || (f[0] === "hotFraction" && v > 1) ||
          (["serverQps", "nodeStorageTB", "cacheNodeGB", "replication", "peakFactor"].indexOf(f[0]) >= 0 && v <= 0);
        inputs[f[0]].input.classList.toggle("ec-invalid", bad);
        inputs[f[0]].input.setAttribute("aria-invalid", bad ? "true" : "false");
        inputs[f[0]].parsed.textContent = bad ? "invalid" : "= " + v.toLocaleString("en-US", { maximumFractionDigits: 4 });
        if (bad) ok = false;
        p[f[0]] = v;
      });
      p.secondsPerDay = useShortcut ? 1e5 : 86400;
      summary.innerHTML = "";
      table.innerHTML = "";
      if (!ok) {
        summary.appendChild(L.el("p", { class: "sd-bad", text: "Fix the highlighted inputs to see results." }));
        return;
      }
      var r = compute(p);
      var spd = useShortcut ? "10⁵" : "86,400";

      [
        stat("Peak read QPS", n(r.peakR)),
        stat("Peak write QPS", n(r.peakW)),
        stat("Read : write", isFinite(r.ratio) ? n(r.ratio) + " : 1" : "reads only"),
        stat("Storage (replicated)", L.fmtBytes(r.storageReplicated)),
        stat("Peak egress", L.fmt(r.egressPeak * 8 / 1e9, 2) + " Gbps"),
        stat("Cache memory", L.fmtBytes(r.cacheBytes))
      ].forEach(function (s) { summary.appendChild(s); });

      var rows = [
        ["Traffic"],
        ["Writes per day", n(r.writesPerDay), "DAU × writes/user = " + n(p.dau) + " × " + n(p.writesPerUser)],
        ["Reads per day", n(r.readsPerDay), "DAU × reads/user = " + n(p.dau) + " × " + n(p.readsPerUser)],
        ["Average write QPS", n(r.avgW), "writes/day ÷ s/day = " + n(r.writesPerDay) + " ÷ " + spd],
        ["Average read QPS", n(r.avgR), "reads/day ÷ s/day = " + n(r.readsPerDay) + " ÷ " + spd],
        ["Peak write QPS", n(r.peakW), "avg × peak factor = " + n(r.avgW) + " × " + n(p.peakFactor)],
        ["Peak read QPS", n(r.peakR), "avg × peak factor = " + n(r.avgR) + " × " + n(p.peakFactor)],
        ["Storage"],
        ["New data per day", L.fmtBytes(r.storagePerDay), "writes/day × bytes/write = " + n(r.writesPerDay) + " × " + L.fmtBytes(p.writeBytes)],
        ["New data per year", L.fmtBytes(r.storagePerYear), "per day × 365"],
        ["Total over retention", L.fmtBytes(r.storageTotal), "per year × " + n(p.retentionYears) + " years"],
        ["Total with replication", L.fmtBytes(r.storageReplicated), "total × RF " + n(p.replication)],
        ["Bandwidth"],
        ["Ingress (avg / peak)", bps(r.ingress) + " / " + L.fmt(r.ingressPeak * 8 / 1e9, 2) + " Gbps", "avg write QPS × bytes/write; × peak factor"],
        ["Egress (avg / peak)", bps(r.egress) + " / " + L.fmt(r.egressPeak * 8 / 1e9, 2) + " Gbps", "avg read QPS × bytes/read; × peak factor"],
        ["Memory"],
        ["Read bytes per day", L.fmtBytes(r.readBytesPerDay), "reads/day × bytes/read"],
        ["Cache memory", L.fmtBytes(r.cacheBytes), "hot fraction × read bytes/day = " + n(p.hotFraction) + " × " + L.fmtBytes(r.readBytesPerDay) + " (upper bound: repeated reads of the same item need memory once)"],
        ["Fleet (rough)"],
        ["App servers", String(r.appServers), "⌈(peak reads + peak writes) ÷ QPS per server⌉ = ⌈" + n(r.peakR + r.peakW) + " ÷ " + n(p.serverQps) + "⌉"],
        ["Storage nodes", String(r.storageNodes), "⌈replicated storage ÷ TB per node⌉ = ⌈" + L.fmtBytes(r.storageReplicated) + " ÷ " + n(p.nodeStorageTB) + " TB⌉"],
        ["Cache nodes", String(r.cacheNodes), "⌈cache memory ÷ GB per node⌉ = ⌈" + L.fmtBytes(r.cacheBytes) + " ÷ " + n(p.cacheNodeGB) + " GB⌉"]
      ];
      table.appendChild(L.el("thead", {}, [L.el("tr", {}, [
        L.el("th", { scope: "col", text: "Quantity" }), L.el("th", { scope: "col", text: "Result" }), L.el("th", { scope: "col", text: "How it is computed" })
      ])]));
      var tbody = L.el("tbody");
      rows.forEach(function (row) {
        if (row.length === 1) {
          tbody.appendChild(L.el("tr", { class: "ec-section" }, [L.el("td", { colspan: "3", text: row[0] })]));
        } else {
          tbody.appendChild(L.el("tr", {}, [
            L.el("td", { text: row[0] }),
            L.el("td", { class: "ec-value", text: row[1] }),
            L.el("td", { class: "ec-formula", text: row[2] })
          ]));
        }
      });
      table.appendChild(tbody);
    }

    applyPreset("Twitter-like");
  });
})();
