/* Shared helpers for interactive labs. Exposes a single global: window.SDLab */
(function () {
  "use strict";
  if (window.SDLab) return;

  function onReady(id, init) {
    function run() {
      var root = document.getElementById(id);
      if (!root || root.dataset.sdInit === "1") return;
      root.dataset.sdInit = "1";
      try {
        init(root);
      } catch (err) {
        root.innerHTML = '<p class="sd-error">This lab failed to load: ' + String(err && err.message || err) + "</p>";
        if (window.console) console.error(err);
      }
    }
    if (window.document$ && typeof window.document$.subscribe === "function") {
      window.document$.subscribe(run);
    } else if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", run);
    } else {
      run();
    }
  }

  /* el("div", {class: "x", onclick: fn}, [children or text]) */
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    attrs = attrs || {};
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === undefined || v === null || v === false) return;
      if (k.slice(0, 2) === "on" && typeof v === "function") node.addEventListener(k.slice(2), v);
      else if (k === "text") node.textContent = v;
      else if (k === "html") node.innerHTML = v;
      else node.setAttribute(k, v === true ? "" : v);
    });
    [].concat(children || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
    });
    // Browsers flag form fields with neither id nor name; give each a unique name.
    if (/^(input|select|textarea)$/.test(tag) && !node.id && !node.name) node.name = "sd-field-" + (++fieldSeq);
    return node;
  }
  var fieldSeq = 0;

  var SVG_NS = "http://www.w3.org/2000/svg";
  function svg(tag, attrs, children) {
    var node = document.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === "text") node.textContent = attrs[k];
      else node.setAttribute(k, attrs[k]);
    });
    [].concat(children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  /* 32-bit FNV-1a hash of a string -> unsigned int */
  function hash32(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    // final avalanche (murmur3 fmix32) for better spread on short keys
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
  }

  /* Deterministic PRNG (mulberry32) */
  function rng(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* Exponential sample with given rate, using rand in [0,1) */
  function expSample(rate, rand) {
    return -Math.log(1 - rand()) / rate;
  }

  function fmt(n, digits) {
    if (n === null || n === undefined || isNaN(n)) return "–";
    if (!isFinite(n)) return "∞";
    var d = digits === undefined ? 2 : digits;
    var abs = Math.abs(n);
    if (abs >= 1e12) return (n / 1e12).toFixed(d) + "T";
    if (abs >= 1e9) return (n / 1e9).toFixed(d) + "B";
    if (abs >= 1e6) return (n / 1e6).toFixed(d) + "M";
    if (abs >= 1e4) return (n / 1e3).toFixed(d) + "K";
    if (abs >= 100) return n.toFixed(0);
    return Number(n.toFixed(d)).toString();
  }

  function fmtBytes(b) {
    if (!isFinite(b)) return "∞";
    var units = ["B", "KB", "MB", "GB", "TB", "PB", "EB"];
    var i = 0;
    while (Math.abs(b) >= 1000 && i < units.length - 1) { b /= 1000; i++; }
    return (b >= 100 ? b.toFixed(0) : b.toFixed(1)) + " " + units[i];
  }

  function fmtDuration(seconds) {
    if (!isFinite(seconds)) return "∞";
    var s = Math.abs(seconds);
    if (s < 1e-6) return (seconds * 1e9).toFixed(0) + " ns";
    if (s < 1e-3) return (seconds * 1e6).toFixed(1) + " µs";
    if (s < 1) return (seconds * 1e3).toFixed(1) + " ms";
    if (s < 120) return seconds.toFixed(1) + " s";
    if (s < 7200) return (seconds / 60).toFixed(1) + " min";
    if (s < 172800) return (seconds / 3600).toFixed(1) + " h";
    if (s < 3.15e7 * 2) return (seconds / 86400).toFixed(1) + " days";
    return (seconds / 3.15e7).toFixed(1) + " years";
  }

  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }

  /* Labeled range slider. Returns {wrap, input, value()} */
  function slider(label, opts, onChange) {
    var id = "sd-" + Math.random().toString(36).slice(2, 9);
    var out = el("output", { for: id, class: "sd-slider-value" });
    var input = el("input", {
      type: "range", id: id, min: opts.min, max: opts.max, step: opts.step || 1, value: opts.value
    });
    function show() { out.textContent = opts.format ? opts.format(+input.value) : input.value; }
    input.addEventListener("input", function () { show(); if (onChange) onChange(+input.value); });
    show();
    var wrap = el("label", { class: "sd-slider", for: id }, [el("span", { class: "sd-slider-label" }, label), input, out]);
    return { wrap: wrap, input: input, value: function () { return +input.value; }, set: function (v) { input.value = v; show(); } };
  }

  function button(label, onClick, extraClass) {
    return el("button", { type: "button", class: "sd-btn" + (extraClass ? " " + extraClass : ""), onclick: onClick }, label);
  }

  function injectStyle(id, css) {
    if (document.getElementById(id)) return;
    var s = document.createElement("style");
    s.id = id;
    s.textContent = css;
    document.head.appendChild(s);
  }

  function store(key) {
    var full = "sdm:" + key;
    return {
      get: function (fallback) {
        try { var v = localStorage.getItem(full); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
      },
      set: function (v) { try { localStorage.setItem(full, JSON.stringify(v)); } catch (e) { /* storage unavailable */ } }
    };
  }

  window.SDLab = {
    onReady: onReady, el: el, svg: svg, hash32: hash32, rng: rng, expSample: expSample,
    fmt: fmt, fmtBytes: fmtBytes, fmtDuration: fmtDuration, clamp: clamp,
    slider: slider, button: button, injectStyle: injectStyle, store: store
  };
})();
