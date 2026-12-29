/* Lab: geohash explorer on an abstract latitude/longitude grid (no map tiles, no network).
   Pure logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";
  var KM_PER_DEG = 6371.0088 * Math.PI / 180;   // mean Earth radius, spherical model
  var R_EARTH = 6371.0088;

  function wrapLon(lon) {
    var x = ((lon + 180) % 360 + 360) % 360 - 180;
    return x;
  }

  // Interleave longitude and latitude bisection bits, longitude first, 5 bits per base32 char.
  function encode(lat, lon, precision) {
    var latLo = -90, latHi = 90, lonLo = -180, lonHi = 180;
    var hash = "", ch = 0, bit = 0, evenBit = true, mid;
    while (hash.length < precision) {
      if (evenBit) {
        mid = (lonLo + lonHi) / 2;
        if (lon >= mid) { ch = ch * 2 + 1; lonLo = mid; } else { ch = ch * 2; lonHi = mid; }
      } else {
        mid = (latLo + latHi) / 2;
        if (lat >= mid) { ch = ch * 2 + 1; latLo = mid; } else { ch = ch * 2; latHi = mid; }
      }
      evenBit = !evenBit;
      if (++bit === 5) { hash += BASE32.charAt(ch); bit = 0; ch = 0; }
    }
    return hash;
  }

  function bbox(hash) {
    var latLo = -90, latHi = 90, lonLo = -180, lonHi = 180, evenBit = true;
    for (var i = 0; i < hash.length; i++) {
      var v = BASE32.indexOf(hash.charAt(i).toLowerCase());
      if (v < 0) throw new Error("invalid geohash character: " + hash.charAt(i));
      for (var b = 4; b >= 0; b--) {
        var on = (v >> b) & 1;
        if (evenBit) { var m = (lonLo + lonHi) / 2; if (on) lonLo = m; else lonHi = m; }
        else { var n = (latLo + latHi) / 2; if (on) latLo = n; else latHi = n; }
        evenBit = !evenBit;
      }
    }
    return { minLat: latLo, maxLat: latHi, minLon: lonLo, maxLon: lonHi };
  }

  function decode(hash) {
    var b = bbox(hash);
    return { lat: (b.minLat + b.maxLat) / 2, lon: (b.minLon + b.maxLon) / 2,
      latErr: (b.maxLat - b.minLat) / 2, lonErr: (b.maxLon - b.minLon) / 2, box: b };
  }

  // Bits of a hash, tagged with the axis each one bisects.
  function bits(hash) {
    var out = [], evenBit = true;
    for (var i = 0; i < hash.length; i++) {
      var v = BASE32.indexOf(hash.charAt(i));
      for (var b = 4; b >= 0; b--) { out.push({ bit: (v >> b) & 1, axis: evenBit ? "lon" : "lat" }); evenBit = !evenBit; }
    }
    return out;
  }

  function cellDegrees(precision) {
    var total = 5 * precision, lonBits = Math.ceil(total / 2), latBits = Math.floor(total / 2);
    return { lonBits: lonBits, latBits: latBits, dLon: 360 / Math.pow(2, lonBits), dLat: 180 / Math.pow(2, latBits) };
  }

  function cellSizeKm(precision, lat) {
    var d = cellDegrees(precision);
    return { w: d.dLon * KM_PER_DEG * Math.cos(lat * Math.PI / 180), h: d.dLat * KM_PER_DEG };
  }

  // Neighbor dx (east +1 / west -1), dy (north +1 / south -1) at the same precision.
  // Returns null past a pole; wraps across the antimeridian.
  function neighbor(hash, dx, dy) {
    var d = decode(hash), lat = d.lat + dy * 2 * d.latErr;
    if (lat > 90 || lat < -90) return null;
    return encode(lat, wrapLon(d.lon + dx * 2 * d.lonErr), hash.length);
  }

  var DIRS = [["nw", -1, 1], ["n", 0, 1], ["ne", 1, 1], ["w", -1, 0], ["c", 0, 0], ["e", 1, 0], ["sw", -1, -1], ["s", 0, -1], ["se", 1, -1]];

  function neighbors(hash) {
    var out = {};
    DIRS.forEach(function (d) { if (d[0] !== "c") out[d[0]] = neighbor(hash, d[1], d[2]); });
    return out;
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    var r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  // Point at distance km and bearing (radians from north) on a sphere.
  function destination(lat, lon, km, bearing) {
    var r = Math.PI / 180, d = km / R_EARTH, p1 = lat * r, l1 = lon * r;
    var p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(bearing));
    var l2 = l1 + Math.atan2(Math.sin(bearing) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return { lat: p2 / r, lon: wrapLon(l2 / r) };
  }

  function commonPrefix(a, b) {
    var n = 0;
    while (n < a.length && n < b.length && a.charAt(n) === b.charAt(n)) n++;
    return n;
  }

  // Area of a lat/lon box on the sphere (km^2).
  function boxAreaKm2(b) {
    var r = Math.PI / 180;
    return R_EARTH * R_EARTH * (b.maxLon - b.minLon) * r * Math.abs(Math.sin(b.maxLat * r) - Math.sin(b.minLat * r));
  }

  function capAreaKm2(radiusKm) {
    return 2 * Math.PI * R_EARTH * R_EARTH * (1 - Math.cos(Math.min(Math.PI, radiusKm / R_EARTH)));
  }

  // Finest precision whose cells are at least radiusKm in both directions at this latitude,
  // so the 3x3 block around the point's cell is guaranteed to contain the whole circle.
  function choosePrecision(radiusKm, lat) {
    var worstLat = Math.min(89.9, Math.abs(lat) + radiusKm / KM_PER_DEG);
    var best = 1;
    for (var p = 1; p <= 12; p++) {
      var s = cellSizeKm(p, worstLat);
      if (s.w >= radiusKm && s.h >= radiusKm) best = p; else break;
    }
    return best;
  }

  // Radius query using the cell that contains the point plus its 8 neighbors.
  // Coverage is measured by sampling points inside the circle on a polar grid (deterministic).
  function radiusQuery(lat, lon, radiusKm, precision, rings) {
    var center = encode(lat, lon, precision), nb = neighbors(center), cells = [center], seen = {};
    seen[center] = true;
    Object.keys(nb).forEach(function (k) { if (nb[k] && !seen[nb[k]]) { seen[nb[k]] = true; cells.push(nb[k]); } });
    var cellsArea = 0;
    cells.forEach(function (h) { cellsArea += boxAreaKm2(bbox(h)); });
    rings = rings || 24;
    var inside = 0, total = 0;
    for (var i = 0; i < rings; i++) {
      var rr = radiusKm * Math.sqrt((i + 0.5) / rings), spokes = Math.max(6, Math.round(6 * (i + 1) * 1.2));
      for (var j = 0; j < spokes; j++) {
        var pt = destination(lat, lon, rr, (j + (i % 2) * 0.5) / spokes * 2 * Math.PI);
        total++;
        if (seen[encode(pt.lat, pt.lon, precision)]) inside++;
      }
    }
    var circleArea = capAreaKm2(radiusKm), covered = total ? inside / total : 1;
    var hitArea = circleArea * covered;
    return {
      center: center, cells: cells, neighbors: nb, cellsArea: cellsArea, circleArea: circleArea,
      coveredFrac: covered, falsePositiveArea: Math.max(0, cellsArea - hitArea),
      falsePositiveFrac: cellsArea > 0 ? Math.max(0, cellsArea - hitArea) / cellsArea : 0
    };
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  var RADII = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000];

  function fmtKm(km) {
    if (!isFinite(km)) return "–";
    if (km < 1) return (km * 1000).toFixed(km < 0.01 ? 2 : (km < 0.1 ? 1 : 0)) + " m";
    if (km < 10) return km.toFixed(2) + " km";
    if (km < 100) return km.toFixed(1) + " km";
    return Math.round(km).toLocaleString("en-US") + " km";
  }
  function fmtArea(km2) {
    if (km2 < 1) return Math.round(km2 * 1e6).toLocaleString("en-US") + " m²";
    if (km2 < 100) return km2.toFixed(2) + " km²";
    return Math.round(km2).toLocaleString("en-US") + " km²";
  }

  S.onReady("lab-geohash", function (root) {
    var ID = "#lab-geohash";
    S.injectStyle("sd-style-geohash", [
      ID + "{--gh-a:var(--md-primary-fg-color);--gh-b:#e53935;--gh-acc:var(--md-accent-fg-color);}",
      "[data-md-color-scheme='slate'] " + ID + "{--gh-a:#9fa8da;--gh-b:#ef9a9a;}",
      ID + " fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .6rem;padding:.4rem .7rem;}",
      ID + " legend{font-weight:600;padding:0 .3rem;}",
      ID + " .gh-views{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:.8rem;}",
      ID + " .gh-cap{font-weight:600;margin:.2rem 0;}",
      ID + " svg text{font-family:var(--md-code-font-family);}",
      ID + " .gh-cell{fill:none;stroke:var(--md-default-fg-color);stroke-opacity:.35;stroke-width:1;}",
      ID + " .gh-center{fill:var(--gh-a);fill-opacity:.16;stroke:var(--gh-a);stroke-width:2;}",
      ID + " .gh-nb{fill:var(--gh-a);fill-opacity:.06;stroke:var(--gh-a);stroke-opacity:.7;stroke-width:1.2;}",
      ID + " .gh-missing{fill:var(--md-default-fg-color);fill-opacity:.06;stroke:none;}",
      ID + " .gh-child{stroke:var(--md-default-fg-color);stroke-opacity:.15;stroke-width:.7;fill:none;}",
      ID + " .gh-childlbl{fill:var(--md-default-fg-color);fill-opacity:.35;font-size:9px;}",
      ID + " .gh-lbl{fill:var(--md-default-fg-color);font-size:11px;}",
      ID + " .gh-lbl-c{fill:var(--gh-a);font-size:12px;font-weight:700;}",
      ID + " .gh-world{fill:var(--md-default-fg-color);fill-opacity:.55;font-size:13px;}",
      ID + " .gh-hi{fill:var(--gh-a);fill-opacity:.2;stroke:var(--gh-a);stroke-width:1.5;}",
      ID + " .gh-circle{fill:var(--gh-acc);fill-opacity:.12;stroke:var(--gh-acc);stroke-width:1.6;}",
      ID + " .gh-ptA{fill:var(--gh-a);stroke:var(--md-default-bg-color);stroke-width:1.5;}",
      ID + " .gh-ptB{fill:var(--gh-b);stroke:var(--md-default-bg-color);stroke-width:1.5;}",
      ID + " .gh-hit{fill:#2e7d32;} .gh-fp{fill:var(--gh-b);fill-opacity:.8;}",
      "[data-md-color-scheme='slate'] " + ID + " .gh-hit{fill:#81c784;}",
      ID + " .gh-hash{font-family:var(--md-code-font-family);font-size:1rem;}",
      ID + " .gh-hash b{color:var(--gh-a);} " + ID + " .gh-hash .gh-dim{opacity:.4;}",
      ID + " .gh-bits{font-family:var(--md-code-font-family);word-break:break-all;line-height:1.7;}",
      ID + " .gh-bits .lon{color:var(--gh-a);font-weight:700;} " + ID + " .gh-bits .lat{color:var(--gh-b);font-weight:700;}",
      ID + " .gh-bits .grp{display:inline-block;margin-right:.5em;padding:0 .2em;border-bottom:2px solid var(--md-default-fg-color--lightest);}",
      ID + " .gh-nbgrid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.3rem;max-width:420px;}",
      ID + " .gh-nbgrid .sd-btn{font-family:var(--md-code-font-family);padding:.25rem .3rem;font-size:.68rem;}",
      ID + " .gh-nbgrid .gh-self{background:transparent;color:var(--md-default-fg-color);border-style:dashed;cursor:default;}",
      ID + " .gh-in{display:inline-flex;gap:.35rem;align-items:center;}",
      ID + " .gh-in input{width:7.5em;}",
      ID + " .gh-row-hi td{font-weight:700;background:var(--md-accent-fg-color--transparent);}",
      ID + " .gh-note{opacity:.8;}"
    ].join("\n"));

    var state = { aLat: 57.64911, aLon: 10.40744, bLat: 57.6495, bLon: 10.4140, precision: 6, radiusIdx: 4, auto: false, seed: 11, target: "A" };

    function num(label, value, step, onchange) {
      var input = S.el("input", { type: "number", step: step, value: value, "aria-label": label, onchange: onchange });
      return { wrap: S.el("label", { class: "gh-in" }, [label, input]), input: input };
    }
    var aLat = num("A lat", state.aLat, "any", readInputs), aLon = num("A lon", state.aLon, "any", readInputs);
    var bLat = num("B lat", state.bLat, "any", readInputs), bLon = num("B lon", state.bLon, "any", readInputs);
    var prec = S.slider("Precision", { min: 1, max: 9, step: 1, value: state.precision, format: function (v) { return v + " chars"; } }, function (v) {
      state.precision = v; state.auto = false; autoCb.checked = false; render();
    });
    var rad = S.slider("Search radius", { min: 0, max: RADII.length - 1, step: 1, value: state.radiusIdx, format: function (v) { return fmtKm(RADII[v]); } }, function (v) {
      state.radiusIdx = v; render();
    });
    var autoCb = S.el("input", { type: "checkbox", id: "gh-auto-" + Math.random().toString(36).slice(2, 8), onchange: function () { state.auto = autoCb.checked; render(); } });
    var target = S.el("select", { "aria-label": "Clicking a view moves", onchange: function () { state.target = target.value; } }, [
      S.el("option", { value: "A", text: "Clicks move point A" }), S.el("option", { value: "B", text: "Clicks move point B" })
    ]);

    function readInputs() {
      var v = [+aLat.input.value, +aLon.input.value, +bLat.input.value, +bLon.input.value];
      if (v.some(function (x) { return !isFinite(x); })) return;
      state.aLat = S.clamp(v[0], -89.99999, 89.99999); state.aLon = wrapLon(v[1]);
      state.bLat = S.clamp(v[2], -89.99999, 89.99999); state.bLon = wrapLon(v[3]);
      render();
    }
    function setPoints(a, b) {
      if (a) { state.aLat = a[0]; state.aLon = a[1]; }
      if (b) { state.bLat = b[0]; state.bLon = b[1]; }
      aLat.input.value = +state.aLat.toFixed(6); aLon.input.value = +state.aLon.toFixed(6);
      bLat.input.value = +state.bLat.toFixed(6); bLon.input.value = +state.bLon.toFixed(6);
    }
    function preset(a, b, p, r) {
      return function () {
        setPoints(a, b);
        if (p) { state.precision = p; prec.set(p); state.auto = false; autoCb.checked = false; }
        if (r !== undefined) { state.radiusIdx = r; rad.set(r); }
        render();
      };
    }

    var fsPts = S.el("fieldset", {}, [S.el("legend", { text: "Points (degrees)" }), S.el("div", { class: "sd-controls" }, [
      aLat.wrap, aLon.wrap, bLat.wrap, bLon.wrap, S.button("Go", readInputs), target
    ])]);
    var fsQ = S.el("fieldset", {}, [S.el("legend", { text: "Cell precision and radius query" }), S.el("div", { class: "sd-controls" }, [
      prec.wrap, rad.wrap, S.el("label", { class: "gh-in", for: autoCb.id }, [autoCb, "Auto-pick precision for the radius"])
    ])]);
    var presets = S.el("div", { class: "sd-controls" }, [
      S.button("Preset: test vector (Aalborg)", preset([57.64911, 10.40744], [57.6495, 10.414], 6, 4), "sd-secondary"),
      S.button("Preset: Greenwich meridian", preset([51.4779, -0.0015], [51.4779, 0.0015], 6, 3), "sd-secondary"),
      S.button("Preset: equator × prime meridian", preset([0.0005, 0.0005], [-0.0005, -0.0005], 5, 2), "sd-secondary"),
      S.button("Preset: near the North Pole", preset([84.5, 30], [84.5, 32], 2, 9), "sd-secondary"),
      S.button("Reseed sample points", function () { state.seed = (Math.imul(state.seed, 1103515245) + 12345) >>> 0; render(); }, "sd-secondary")
    ]);
    root.appendChild(fsPts);
    root.appendChild(fsQ);
    root.appendChild(presets);

    var WW = 720, WH = 360, ZW = 560, ZH = 420;
    var world = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 " + WW + " " + WH, role: "img", "aria-label": "World grid of the 32 one-character geohash cells; click to place a point" });
    var zoom = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 " + ZW + " " + ZH, role: "img", "aria-label": "The selected cell, its eight neighbors, its 32 child cells and the search circle; click to place a point" });
    var zoomCap = S.el("div", { class: "gh-cap" });
    root.appendChild(S.el("div", { class: "gh-views" }, [
      S.el("div", {}, [S.el("div", { class: "gh-cap", text: "World: 32 one-character cells (8 columns × 4 rows)" }), world]),
      S.el("div", {}, [zoomCap, zoom])
    ]));

    var hashOut = S.el("div", { class: "gh-hash", "aria-live": "polite" });
    var bitsOut = S.el("div", { class: "gh-bits" });
    var stats = S.el("div", { class: "sd-grid" });
    var nbGrid = S.el("div", { class: "gh-nbgrid", role: "group", "aria-label": "Neighbor cells; activate one to move point A there" });
    var cmpOut = S.el("p");
    var table = S.el("table", { class: "sd-table" });
    root.appendChild(hashOut);
    root.appendChild(bitsOut);
    root.appendChild(stats);
    root.appendChild(S.el("div", { class: "gh-cap", text: "Neighbors (activate a cell to move point A to its center)" }));
    root.appendChild(nbGrid);
    root.appendChild(cmpOut);
    root.appendChild(S.el("div", { class: "gh-cap", text: "How cells shrink with precision at point A's latitude" }));
    root.appendChild(table);

    function svgPoint(evt, el, vw, vh) {
      var r = el.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return { x: (evt.clientX - r.left) / r.width * vw, y: (evt.clientY - r.top) / r.height * vh };
    }
    function place(lat, lon) {
      lat = S.clamp(lat, -89.99999, 89.99999); lon = wrapLon(lon);
      if (state.target === "B") setPoints(null, [lat, lon]); else setPoints([lat, lon], null);
      render();
    }
    world.addEventListener("click", function (e) {
      var pt = svgPoint(e, world, WW, WH);
      if (pt) place(90 - pt.y / WH * 180, pt.x / WW * 360 - 180);
    });
    var zoomInv = null;
    zoom.addEventListener("click", function (e) {
      var pt = svgPoint(e, zoom, ZW, ZH);
      if (pt && zoomInv) { var ll = zoomInv(pt.x, pt.y); place(ll.lat, ll.lon); }
    });

    function stat(label, value) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value", text: value })]);
    }
    function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }

    function render() {
      var radius = RADII[state.radiusIdx];
      var p = state.auto ? choosePrecision(radius, state.aLat) : state.precision;
      if (state.auto) prec.set(p);
      var hA = encode(state.aLat, state.aLon, p), full = encode(state.aLat, state.aLon, 9);
      var hB = encode(state.bLat, state.bLon, p), fullB = encode(state.bLat, state.bLon, 9);
      var dec = decode(hA), size = cellSizeKm(p, dec.lat);
      var q = radiusQuery(state.aLat, state.aLon, radius, p);

      // hash + bits
      clear(hashOut);
      hashOut.appendChild(document.createTextNode("A = "));
      hashOut.appendChild(S.el("b", { text: full.slice(0, p) }));
      hashOut.appendChild(S.el("span", { class: "gh-dim", text: full.slice(p) }));
      hashOut.appendChild(document.createTextNode("   B = "));
      hashOut.appendChild(S.el("b", { text: fullB.slice(0, p) }));
      hashOut.appendChild(S.el("span", { class: "gh-dim", text: fullB.slice(p) }));
      clear(bitsOut);
      bitsOut.appendChild(S.el("span", { text: "Bits of A (" }));
      bitsOut.appendChild(S.el("span", { class: "lon", text: "longitude" }));
      bitsOut.appendChild(document.createTextNode(" / "));
      bitsOut.appendChild(S.el("span", { class: "lat", text: "latitude" }));
      bitsOut.appendChild(document.createTextNode(", interleaved, 5 per character): "));
      var bs = bits(hA);
      for (var c = 0; c < p; c++) {
        var grp = S.el("span", { class: "grp" });
        for (var k = 0; k < 5; k++) { var bb = bs[c * 5 + k]; grp.appendChild(S.el("span", { class: bb.axis, text: String(bb.bit) })); }
        grp.appendChild(document.createTextNode("→" + hA.charAt(c)));
        bitsOut.appendChild(grp);
      }

      // stats
      clear(stats);
      var box = dec.box;
      stats.appendChild(stat("Cell " + hA, fmtKm(size.w) + " × " + fmtKm(size.h)));
      stats.appendChild(stat("Latitude range", box.minLat.toFixed(5) + "° … " + box.maxLat.toFixed(5) + "°"));
      stats.appendChild(stat("Longitude range", box.minLon.toFixed(5) + "° … " + box.maxLon.toFixed(5) + "°"));
      stats.appendChild(stat("Decoded center ± error", dec.lat.toFixed(5) + ", " + dec.lon.toFixed(5) + " ± " + fmtKm(dec.latErr * KM_PER_DEG)));
      stats.appendChild(stat("Radius query (" + fmtKm(radius) + ")", q.cells.length + " cells · " + fmtArea(q.cellsArea) + " scanned"));
      var covTxt = q.coveredFrac >= 0.9995 ? "100% of circle covered" : (q.coveredFrac * 100).toFixed(1) + "% covered: results missed";
      stats.appendChild(stat("Coverage", covTxt));
      stats.appendChild(stat("False-positive area", fmtArea(q.falsePositiveArea) + " (" + (q.falsePositiveFrac * 100).toFixed(0) + "% of scanned)"));
      stats.appendChild(stat("Auto precision for radius", String(choosePrecision(radius, state.aLat)) + " chars"));

      // neighbors
      clear(nbGrid);
      DIRS.forEach(function (d) {
        var h = d[0] === "c" ? hA : q.neighbors[d[0]];
        var label = d[0].toUpperCase() + " " + (h || "none (pole)");
        if (d[0] === "c" || !h) { nbGrid.appendChild(S.el("button", { type: "button", class: "sd-btn gh-self", disabled: !h || d[0] === "c" ? true : null, text: d[0] === "c" ? "cell " + hA : label })); return; }
        nbGrid.appendChild(S.button(label, function () { var dd = decode(h); setPoints([dd.lat, dd.lon], null); render(); }, "sd-secondary"));
      });

      // A vs B comparison
      var cp = commonPrefix(full, fullB), dist = haversineKm(state.aLat, state.aLon, state.bLat, state.bLon);
      var bIn = q.cells.indexOf(hB) >= 0;
      cmpOut.innerHTML = "";
      cmpOut.appendChild(document.createTextNode("A and B are " + fmtKm(dist) + " apart and share a " + cp + "-character prefix (" + (cp ? "“" + full.slice(0, cp) + "”" : "nothing") + "). "));
      cmpOut.appendChild(S.el("span", { class: hA === hB ? "sd-ok" : (bIn ? "sd-warn" : "sd-bad"),
        text: hA === hB ? "At precision " + p + " they are in the same cell." :
          (bIn ? "At precision " + p + " B is in a neighbor of A's cell: a prefix-only search would miss it; the 3×3 search finds it." :
            "At precision " + p + " B is outside A's 3×3 block.") }));

      // precision table
      clear(table);
      table.appendChild(S.el("thead", {}, S.el("tr", {}, ["Precision", "Cell of A", "Width × height", "Cell area", "Bits (lon/lat)"].map(function (h) { return S.el("th", { text: h }); }))));
      var tb = S.el("tbody");
      for (var pp = 1; pp <= 9; pp++) {
        var hh = full.slice(0, pp), cs = cellSizeKm(pp, decode(hh).lat), cd = cellDegrees(pp);
        tb.appendChild(S.el("tr", { class: pp === p ? "gh-row-hi" : null }, [
          S.el("td", { text: String(pp) }), S.el("td", { text: hh }), S.el("td", { text: fmtKm(cs.w) + " × " + fmtKm(cs.h) }),
          S.el("td", { text: fmtArea(boxAreaKm2(bbox(hh))) }), S.el("td", { text: cd.lonBits + " / " + cd.latBits })
        ]));
      }
      table.appendChild(tb);

      drawWorld(hA);
      drawZoom(hA, p, q, radius, hB);
    }

    function drawWorld(hA) {
      clear(world);
      var x = function (lon) { return (lon + 180) / 360 * WW; }, y = function (lat) { return (90 - lat) / 180 * WH; };
      for (var i = 0; i < 32; i++) {
        var ch = BASE32.charAt(i), b = bbox(ch), isA = ch === hA.charAt(0);
        world.appendChild(S.svg("rect", { x: x(b.minLon), y: y(b.maxLat), width: x(b.maxLon) - x(b.minLon), height: y(b.minLat) - y(b.maxLat), class: isA ? "gh-hi" : "gh-cell" }));
        world.appendChild(S.svg("text", { x: (x(b.minLon) + x(b.maxLon)) / 2, y: (y(b.minLat) + y(b.maxLat)) / 2 + 5, "text-anchor": "middle", class: "gh-world", text: ch }));
      }
      var cb = bbox(hA), w = Math.max(3, x(cb.maxLon) - x(cb.minLon)), h = Math.max(3, y(cb.minLat) - y(cb.maxLat));
      world.appendChild(S.svg("rect", { x: x(cb.minLon), y: y(cb.maxLat), width: w, height: h, class: "gh-center" }));
      world.appendChild(S.svg("circle", { cx: x(state.bLon), cy: y(state.bLat), r: 4, class: "gh-ptB" }));
      world.appendChild(S.svg("circle", { cx: x(state.aLon), cy: y(state.aLat), r: 4, class: "gh-ptA" }));
    }

    function drawZoom(hA, p, q, radius, hB) {
      clear(zoom);
      var d = decode(hA), lat0 = d.lat, lon0 = d.lon, cosL = Math.max(0.01, Math.cos(lat0 * Math.PI / 180));
      var cw = 2 * d.lonErr * KM_PER_DEG * cosL, chh = 2 * d.latErr * KM_PER_DEG;
      // local km coordinates relative to the center of A's cell
      var ax = wrapLon(state.aLon - lon0) * KM_PER_DEG * cosL, ay = (state.aLat - lat0) * KM_PER_DEG;
      var minX = Math.min(-1.5 * cw, ax - radius), maxX = Math.max(1.5 * cw, ax + radius);
      var minY = Math.min(-1.5 * chh, ay - radius), maxY = Math.max(1.5 * chh, ay + radius);
      var pad = 16, sc = Math.min((ZW - 2 * pad) / (maxX - minX), (ZH - 2 * pad) / (maxY - minY));
      var ox = ZW / 2 - (minX + maxX) / 2 * sc, oy = ZH / 2 + (minY + maxY) / 2 * sc;
      var X = function (km) { return ox + km * sc; }, Y = function (km) { return oy - km * sc; };
      zoomInv = function (px, py) {
        var kx = (px - ox) / sc, ky = (oy - py) / sc;
        return { lat: lat0 + ky / KM_PER_DEG, lon: lon0 + kx / (KM_PER_DEG * cosL) };
      };
      zoomCap.textContent = "Cell " + hA + " (precision " + p + "), its 8 neighbors and 32 children";
      var rand = S.rng(state.seed);
      // neighbor cells
      DIRS.forEach(function (dd) {
        var h = dd[0] === "c" ? hA : q.neighbors[dd[0]];
        var rx = X((dd[1] - 0.5) * cw), ry = Y((dd[2] + 0.5) * chh);
        zoom.appendChild(S.svg("rect", { x: rx, y: ry, width: cw * sc, height: chh * sc, class: !h ? "gh-missing" : (dd[0] === "c" ? "gh-center" : "gh-nb") }));
        if (h && cw * sc > 40) zoom.appendChild(S.svg("text", { x: rx + 4, y: ry + 13, class: dd[0] === "c" ? "gh-lbl-c" : "gh-lbl", text: h }));
      });
      // children of the center cell (next precision level)
      if (p < 12 && cw * sc > 60) {
        for (var i = 0; i < 32; i++) {
          var chh2 = hA + BASE32.charAt(i), cb = bbox(chh2);
          var x1 = X(wrapLon(cb.minLon - lon0) * KM_PER_DEG * cosL), x2 = X(wrapLon(cb.maxLon - lon0) * KM_PER_DEG * cosL);
          if (x2 < x1) x2 = X(0.5 * cw);
          var y1 = Y((cb.maxLat - lat0) * KM_PER_DEG), y2 = Y((cb.minLat - lat0) * KM_PER_DEG);
          zoom.appendChild(S.svg("rect", { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1), class: "gh-child" }));
          zoom.appendChild(S.svg("text", { x: (x1 + x2) / 2, y: (y1 + y2) / 2 + 3, "text-anchor": "middle", class: "gh-childlbl", text: BASE32.charAt(i) }));
        }
      }
      // sample candidate points uniformly in the 3x3 block: hits vs false positives
      if (q.coveredFrac > 0) {
        for (var s = 0; s < 120; s++) {
          var kx = (rand() * 3 - 1.5) * cw, ky = (rand() * 3 - 1.5) * chh;
          var plat = lat0 + ky / KM_PER_DEG, plon = lon0 + kx / (KM_PER_DEG * cosL);
          if (plat > 90 || plat < -90) continue;
          var inC = haversineKm(state.aLat, state.aLon, plat, wrapLon(plon)) <= radius;
          zoom.appendChild(S.svg("circle", { cx: X(kx), cy: Y(ky), r: 2.2, class: inC ? "gh-hit" : "gh-fp" }));
        }
      }
      zoom.appendChild(S.svg("circle", { cx: X(ax), cy: Y(ay), r: radius * sc, class: "gh-circle" }));
      var bx = wrapLon(state.bLon - lon0) * KM_PER_DEG * cosL, by = (state.bLat - lat0) * KM_PER_DEG;
      if (X(bx) > -10 && X(bx) < ZW + 10 && Y(by) > -10 && Y(by) < ZH + 10) {
        zoom.appendChild(S.svg("circle", { cx: X(bx), cy: Y(by), r: 5, class: "gh-ptB" }));
        zoom.appendChild(S.svg("text", { x: X(bx) + 7, y: Y(by) - 6, class: "gh-lbl", text: "B " + hB }));
      }
      zoom.appendChild(S.svg("circle", { cx: X(ax), cy: Y(ay), r: 5, class: "gh-ptA" }));
      zoom.appendChild(S.svg("text", { x: X(ax) + 7, y: Y(ay) + 14, class: "gh-lbl", text: "A" }));
      var legendY = ZH - 6;
      zoom.appendChild(S.svg("text", { x: 6, y: legendY, class: "gh-lbl", text: "dots: green = inside circle, red = false positive the scan must filter" }));
    }

    render();
  });
})();
