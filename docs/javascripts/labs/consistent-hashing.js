/* Lab: consistent hashing ring with virtual nodes vs naive hash mod N. */
(function () {
  "use strict";

  var TWO32 = 4294967296;

  /* ---------- pure core (no DOM) ---------- */

  /* Build a sorted ring of virtual-node positions. Returns {pos: number[], owner: string[]}. */
  function buildRing(serverIds, vnodes, hash) {
    var pts = [];
    serverIds.forEach(function (id) {
      for (var v = 0; v < vnodes; v++) pts.push({ pos: hash(id + "#vn" + v), owner: id });
    });
    pts.sort(function (a, b) { return a.pos - b.pos || (a.owner < b.owner ? -1 : 1); });
    return { pos: pts.map(function (p) { return p.pos; }), owner: pts.map(function (p) { return p.owner; }) };
  }

  /* First virtual node clockwise from h (position >= h), wrapping to index 0. */
  function lookup(ring, h) {
    var lo = 0, hi = ring.pos.length;
    if (hi === 0) return null;
    while (lo < hi) {
      var mid = (lo + hi) >>> 1;
      if (ring.pos[mid] < h) lo = mid + 1; else hi = mid;
    }
    return ring.owner[lo === ring.pos.length ? 0 : lo];
  }

  function keyHashes(count, salt, hash) {
    var out = new Array(count);
    for (var i = 0; i < count; i++) out[i] = hash("key:" + salt + ":" + i);
    return out;
  }

  function assignRing(ring, hashes) {
    return hashes.map(function (h) { return lookup(ring, h); });
  }

  function assignModN(serverIds, hashes) {
    var n = serverIds.length;
    return hashes.map(function (h) { return n ? serverIds[h % n] : null; });
  }

  function loadStats(owners, serverIds) {
    var counts = {};
    serverIds.forEach(function (id) { counts[id] = 0; });
    owners.forEach(function (o) { if (o !== null && counts[o] !== undefined) counts[o]++; });
    var vals = serverIds.map(function (id) { return counts[id]; });
    var n = vals.length || 1;
    var ideal = owners.length / n;
    var mean = vals.reduce(function (a, b) { return a + b; }, 0) / n;
    var variance = vals.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / n;
    return {
      counts: counts,
      ideal: ideal,
      min: vals.length ? Math.min.apply(null, vals) : 0,
      max: vals.length ? Math.max.apply(null, vals) : 0,
      std: Math.sqrt(variance)
    };
  }

  function movedFraction(before, after) {
    if (!before || before.length !== after.length || !after.length) return null;
    var moved = 0;
    for (var i = 0; i < after.length; i++) if (before[i] !== after[i]) moved++;
    return moved / after.length;
  }

  var core = {
    buildRing: buildRing, lookup: lookup, keyHashes: keyHashes, assignRing: assignRing,
    assignModN: assignModN, loadStats: loadStats, movedFraction: movedFraction
  };
  if (typeof module === "object" && module && module.exports) module.exports = core;
  if (typeof document === "undefined" || typeof window === "undefined" || !window.SDLab) return;

  /* ---------- UI ---------- */
  var L = window.SDLab;
  var ID = "lab-consistent-hashing";

  L.injectStyle("sd-style-" + ID, [
    "#" + ID + " .ch-layout{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:.8rem;align-items:start}",
    "#" + ID + " svg{color:var(--md-default-fg-color)}",
    "#" + ID + " .ch-ring{fill:none;stroke:currentColor;stroke-opacity:.3;stroke-width:2}",
    "#" + ID + " .ch-axis{stroke:currentColor;stroke-opacity:.35}",
    "#" + ID + " .ch-ideal{stroke:var(--md-accent-fg-color);stroke-dasharray:5 4;stroke-width:1.5}",
    "#" + ID + " .ch-text{fill:currentColor;font-size:10px;font-family:var(--md-code-font-family)}",
    "#" + ID + " .ch-title{fill:currentColor;font-size:12px;font-weight:600}",
    "#" + ID + " .ch-caption{font-size:.65rem;opacity:.8;margin:.2rem 0 0}",
    "#" + ID + " .ch-cmp .sd-stat-value{font-size:.95rem}"
  ].join("\n"));

  function colorFor(id) {
    var n = parseInt(String(id).slice(1), 10) || 0;
    return "hsl(" + Math.round((n * 137.508) % 360) + ",68%,52%)";
  }
  function pct(x) { return x === null || x === undefined ? "–" : (x * 100).toFixed(1) + "%"; }

  L.onReady(ID, function (root) {
    var state = {
      servers: [], nextId: 1, vnodes: 50, keys: 2000, salt: 1,
      rand: L.rng(42), lastChange: null
    };
    for (var i = 0; i < 5; i++) state.servers.push("S" + state.nextId++);

    var ring, hashes, ownersRing, ownersMod;

    function recompute() {
      ring = buildRing(state.servers, state.vnodes, L.hash32);
      ownersRing = assignRing(ring, hashes);
      ownersMod = assignModN(state.servers, hashes);
    }
    function rehashKeys() { hashes = keyHashes(state.keys, state.salt, L.hash32); }

    /* membership change: compute moved fractions for both schemes */
    function changeMembership(mutate, label) {
      var beforeRing = ownersRing, beforeMod = ownersMod, nBefore = state.servers.length;
      mutate();
      recompute();
      var nAfter = state.servers.length;
      state.lastChange = {
        label: label,
        ring: movedFraction(beforeRing, ownersRing),
        mod: movedFraction(beforeMod, ownersMod),
        idealRing: nAfter > nBefore ? (nAfter - nBefore) / nAfter : (nBefore - nAfter) / nBefore,
        nBefore: nBefore, nAfter: nAfter
      };
      serversSlider.set(state.servers.length);
      render();
    }

    function addServer() {
      if (state.servers.length >= 20) return;
      var id = "S" + state.nextId++;
      changeMembership(function () { state.servers.push(id); }, "Added " + id);
    }
    function removeServer() {
      if (state.servers.length <= 1) return;
      var idx = Math.floor(state.rand() * state.servers.length);
      var id = state.servers[idx];
      changeMembership(function () { state.servers.splice(idx, 1); }, "Removed " + id + " (chosen at random)");
    }

    /* ---- controls ---- */
    var serversSlider = L.slider("Servers", { min: 1, max: 20, value: state.servers.length }, function (n) {
      var cur = state.servers.length;
      if (n === cur) return;
      var added = [], removed = [];
      changeMembership(function () {
        while (state.servers.length < n) { var id = "S" + state.nextId++; state.servers.push(id); added.push(id); }
        while (state.servers.length > n) removed.push(state.servers.pop());
      }, added.length ? "Added " + added.join(", ") : "Removed " + removed.join(", "));
    });
    var vnodeSlider = L.slider("Virtual nodes / server", { min: 1, max: 200, value: state.vnodes }, function (v) {
      state.vnodes = v; state.lastChange = null; recompute(); scheduleRender();
    });
    var keySlider = L.slider("Keys", { min: 100, max: 5000, step: 100, value: state.keys }, function (k) {
      state.keys = k; state.lastChange = null; rehashKeys(); recompute(); scheduleRender();
    });
    var btnAdd = L.button("Add server", addServer);
    var btnRemove = L.button("Remove random server", removeServer, "sd-secondary");
    var btnReseed = L.button("Reshuffle keys", function () {
      state.salt++; state.lastChange = null; rehashKeys(); recompute(); render();
    }, "sd-secondary");

    var controls = L.el("div", { class: "sd-controls" }, [
      serversSlider.wrap, vnodeSlider.wrap, keySlider.wrap
    ]);
    var buttons = L.el("div", { class: "sd-controls" }, [btnAdd, btnRemove, btnReseed]);

    var statsGrid = L.el("div", { class: "sd-grid", "aria-live": "polite" });
    var cmpGrid = L.el("div", { class: "sd-grid ch-cmp", "aria-live": "polite" });
    var changeNote = L.el("p", { class: "ch-caption" });

    var ringSvg = L.svg("svg", { viewBox: "0 0 400 400", class: "sd-canvas", role: "img",
      "aria-label": "Hash ring showing virtual nodes as ticks and keys as dots, colored by owning server" });
    var barSvg = L.svg("svg", { viewBox: "0 0 600 260", class: "sd-canvas", role: "img",
      "aria-label": "Bar chart of keys per server compared with the ideal even share" });

    root.appendChild(controls);
    root.appendChild(buttons);
    root.appendChild(statsGrid);
    root.appendChild(L.el("h4", { text: "Last membership change: consistent hashing vs hash mod N" }));
    root.appendChild(cmpGrid);
    root.appendChild(changeNote);
    root.appendChild(L.el("div", { class: "ch-layout" }, [
      L.el("div", {}, [ringSvg, L.el("p", { class: "ch-caption", text: "Ring: outer ticks are virtual nodes, inner dots are keys. A key belongs to the first virtual node clockwise from it." })]),
      L.el("div", {}, [barSvg, L.el("p", { class: "ch-caption", text: "Keys per server. Dashed line = ideal share (keys / servers)." })])
    ]));

    function stat(label, value, cls) {
      return L.el("div", { class: "sd-stat" }, [
        L.el("div", { class: "sd-stat-label", text: label }),
        L.el("div", { class: "sd-stat-value" + (cls ? " " + cls : ""), text: value })
      ]);
    }

    var pending = false;
    function scheduleRender() {
      if (pending) return;
      pending = true;
      var cb = function () { pending = false; render(); };
      if (window.requestAnimationFrame) window.requestAnimationFrame(cb); else setTimeout(cb, 16);
    }

    function render() {
      var st = loadStats(ownersRing, state.servers);
      var ideal = st.ideal || 1;
      var maxPct = st.max / ideal;
      statsGrid.innerHTML = "";
      [
        stat("Servers", String(state.servers.length)),
        stat("Virtual nodes on ring", String(ring.pos.length)),
        stat("Keys", String(state.keys)),
        stat("Ideal keys / server", st.ideal.toFixed(1)),
        stat("Min load (% of ideal)", pct(st.min / ideal)),
        stat("Max load (% of ideal)", pct(maxPct), maxPct > 1.3 ? "sd-bad" : maxPct > 1.1 ? "sd-warn" : "sd-ok"),
        stat("Std dev (% of ideal)", pct(st.std / ideal))
      ].forEach(function (n) { statsGrid.appendChild(n); });

      cmpGrid.innerHTML = "";
      var c = state.lastChange;
      if (c && c.ring !== null) {
        cmpGrid.appendChild(stat("Moved: consistent hashing", pct(c.ring), "sd-ok"));
        cmpGrid.appendChild(stat("Moved: hash mod N", pct(c.mod), c.mod > 0.5 ? "sd-bad" : "sd-warn"));
        cmpGrid.appendChild(stat("Minimum possible", pct(c.idealRing)));
        changeNote.textContent = c.label + " (N " + c.nBefore + " → " + c.nAfter + "). Consistent hashing only moves keys to or from the changed server(s); hash mod N reshuffles almost everything because the divisor changed.";
      } else {
        cmpGrid.appendChild(stat("Moved: consistent hashing", "–"));
        cmpGrid.appendChild(stat("Moved: hash mod N", "–"));
        changeNote.textContent = "Add or remove a server (button or Servers slider) to compare how many keys each scheme moves.";
      }
      btnAdd.disabled = state.servers.length >= 20;
      btnRemove.disabled = state.servers.length <= 1;
      drawRing();
      drawBars(st);
    }

    function drawRing() {
      while (ringSvg.firstChild) ringSvg.removeChild(ringSvg.firstChild);
      var cx = 200, cy = 200, R = 165;
      ringSvg.appendChild(L.svg("circle", { cx: cx, cy: cy, r: R, class: "ch-ring" }));
      function ang(h) { return (h / TWO32) * 2 * Math.PI - Math.PI / 2; }
      var tickPaths = {}, dotPaths = {};
      state.servers.forEach(function (id) { tickPaths[id] = []; dotPaths[id] = []; });
      var tickLen = ring.pos.length > 1000 ? 7 : 12;
      for (var i = 0; i < ring.pos.length; i++) {
        var a = ang(ring.pos[i]), ca = Math.cos(a), sa = Math.sin(a);
        tickPaths[ring.owner[i]].push("M" + (cx + (R - 3) * ca).toFixed(1) + " " + (cy + (R - 3) * sa).toFixed(1) +
          "L" + (cx + (R + tickLen) * ca).toFixed(1) + " " + (cy + (R + tickLen) * sa).toFixed(1));
      }
      var dotR = state.keys > 2500 ? 1.1 : 1.6;
      for (var k = 0; k < hashes.length; k++) {
        var h = hashes[k], ak = ang(h);
        var jitter = (Math.imul(h, 0x9e3779b1) >>> 0) / TWO32; /* deterministic radial spread */
        var r = R - 14 - jitter * 70;
        var x = cx + r * Math.cos(ak), y = cy + r * Math.sin(ak);
        dotPaths[ownersRing[k]].push("M" + (x - dotR).toFixed(1) + " " + y.toFixed(1) +
          "a" + dotR + " " + dotR + " 0 1 0 " + (2 * dotR) + " 0a" + dotR + " " + dotR + " 0 1 0 " + (-2 * dotR) + " 0");
      }
      state.servers.forEach(function (id) {
        var col = colorFor(id);
        if (dotPaths[id].length) ringSvg.appendChild(L.svg("path", { d: dotPaths[id].join(""), fill: col, "fill-opacity": "0.85" }));
        if (tickPaths[id].length) ringSvg.appendChild(L.svg("path", { d: tickPaths[id].join(""), stroke: col, "stroke-width": ring.pos.length > 1000 ? 1 : 2 }));
      });
      ringSvg.appendChild(L.svg("text", { x: cx, y: cy - 6, "text-anchor": "middle", class: "ch-title", text: state.servers.length + " servers × " + state.vnodes + " vnodes" }));
      ringSvg.appendChild(L.svg("text", { x: cx, y: cy + 12, "text-anchor": "middle", class: "ch-text", text: state.keys + " keys" }));
    }

    function drawBars(st) {
      while (barSvg.firstChild) barSvg.removeChild(barSvg.firstChild);
      var W = 600, H = 260, padL = 44, padR = 10, padT = 16, padB = 34;
      var ids = state.servers;
      var maxV = Math.max(st.max, st.ideal * 1.25, 1);
      var plotW = W - padL - padR, plotH = H - padT - padB;
      var bw = plotW / ids.length;
      function y(v) { return padT + plotH - (v / maxV) * plotH; }
      barSvg.appendChild(L.svg("line", { x1: padL, y1: padT + plotH, x2: W - padR, y2: padT + plotH, class: "ch-axis" }));
      barSvg.appendChild(L.svg("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, class: "ch-axis" }));
      [0, 0.5, 1].forEach(function (f) {
        var v = maxV * f;
        barSvg.appendChild(L.svg("text", { x: padL - 4, y: y(v) + 3, "text-anchor": "end", class: "ch-text", text: Math.round(v) }));
      });
      ids.forEach(function (id, i) {
        var v = st.counts[id];
        var x = padL + i * bw + bw * 0.12;
        var rect = L.svg("rect", { x: x.toFixed(1), y: y(v).toFixed(1), width: (bw * 0.76).toFixed(1), height: Math.max(0, padT + plotH - y(v)).toFixed(1), fill: colorFor(id), rx: 2 });
        rect.appendChild(L.svg("title", { text: id + ": " + v + " keys (" + pct(v / (st.ideal || 1)) + " of ideal)" }));
        barSvg.appendChild(rect);
        if (bw >= 22) barSvg.appendChild(L.svg("text", { x: (padL + i * bw + bw / 2).toFixed(1), y: H - padB + 14, "text-anchor": "middle", class: "ch-text", text: id }));
      });
      barSvg.appendChild(L.svg("line", { x1: padL, y1: y(st.ideal), x2: W - padR, y2: y(st.ideal), class: "ch-ideal" }));
      barSvg.appendChild(L.svg("text", { x: W - padR, y: y(st.ideal) - 4, "text-anchor": "end", class: "ch-text", text: "ideal " + st.ideal.toFixed(0) }));
    }

    rehashKeys();
    recompute();
    render();
  });
})();
