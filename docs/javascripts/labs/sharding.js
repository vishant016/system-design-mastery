/* Lab: sharding schemes, skewed (Zipf) keys, hot-key mitigations and rebalancing cost.
   Pure simulation logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var SCHEMES = [
    { key: "mod", name: "hash(key) mod N" },
    { key: "ring", name: "Consistent hashing (virtual nodes)" },
    { key: "range", name: "Range partitioning (sorted keys)" },
    { key: "fixed", name: "Fixed partitions mapped to nodes" }
  ];

  function defaultParams() {
    return {
      keys: 100000,      // key-space size
      skew: 1.0,         // Zipf exponent s: weight of the key ranked i is 1 / i^s
      nodes: 10,
      vnodes: 16,        // virtual nodes per physical node (consistent hashing)
      partitions: 256,   // fixed partitions (hash(key) mod P, then partition -> node)
      readPct: 90,       // share of requests that are reads
      cacheTop: 0,       // the hottest C keys are cached in front: their reads never reach a shard
      saltK: 1,          // split the hottest key into k salted sub-keys (1 = off)
      rangeSplits: 0,    // load-based splits of hot ranges (range scheme only)
      keyOrder: "random",// "random" (e.g. user ids) or "recent" (hot keys adjacent, e.g. timestamps)
      totalRps: 100000,  // total request rate, for readable per-node numbers
      seed: 7
    };
  }

  // murmur3 fmix32: a fast integer hash with good avalanche
  function mix32(x) {
    x = x >>> 0;
    x ^= x >>> 16; x = Math.imul(x, 0x85ebca6b);
    x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35);
    x ^= x >>> 16;
    return x >>> 0;
  }

  // Key identities, popularity weights and sort positions. Key "rank" r is the r-th most popular.
  function prepare(K, s, seed, keyOrder) {
    var w = new Float64Array(K), h = new Uint32Array(K), pos = new Uint32Array(K), sum = 0, i;
    var salt = mix32(seed * 0x9e3779b1 + 0x51ed27);
    for (i = 0; i < K; i++) { w[i] = s === 0 ? 1 : Math.pow(i + 1, -s); sum += w[i]; }
    for (i = 0; i < K; i++) { w[i] /= sum; h[i] = mix32(Math.imul(i + 1, 0x9e3779b1) ^ salt); }
    if (keyOrder === "recent") {
      // newest keys sort last and are the hottest: rank 0 has the largest position
      for (i = 0; i < K; i++) pos[i] = K - 1 - i;
    } else {
      // positions independent of popularity: a seeded shuffle
      var perm = new Uint32Array(K), a = mix32(salt ^ 0x1234567);
      for (i = 0; i < K; i++) perm[i] = i;
      for (i = K - 1; i > 0; i--) {
        a = mix32(a + 0x6d2b79f5);
        var j = a % (i + 1), t = perm[i]; perm[i] = perm[j]; perm[j] = t;
      }
      for (i = 0; i < K; i++) pos[i] = perm[i];
    }
    return { K: K, s: s, seed: seed, keyOrder: keyOrder, w: w, h: h, pos: pos, salt: salt };
  }

  // ---- placement functions -------------------------------------------------------------
  function buildRing(nodes, vnodes, salt) {
    var pts = [];
    for (var n = 0; n < nodes; n++) for (var v = 0; v < vnodes; v++) pts.push({ at: mix32(mix32(n * 7919 + 17) ^ mix32(v + 1) ^ salt), node: n });
    pts.sort(function (a, b) { return a.at - b.at; });
    var at = new Uint32Array(pts.length), node = new Uint16Array(pts.length);
    for (var i = 0; i < pts.length; i++) { at[i] = pts[i].at; node[i] = pts[i].node; }
    return { at: at, node: node };
  }
  function ringLookup(ring, hv) {
    var lo = 0, hi = ring.at.length;
    while (lo < hi) { var mid = (lo + hi) >>> 1; if (ring.at[mid] < hv) lo = mid + 1; else hi = mid; }
    return ring.node[lo === ring.at.length ? 0 : lo];
  }
  // Ring hash for a key is decorrelated from the mod-N hash.
  function ringHash(hv) { return mix32(hv ^ 0x27d4eb2f); }

  // Equal-key-count ranges over sorted positions.
  function equalRanges(K, nodes) {
    var r = [];
    for (var n = 0; n < nodes; n++) r.push({ lo: Math.floor(n * K / nodes), hi: Math.floor((n + 1) * K / nodes), node: n });
    return r.filter(function (x) { return x.hi > x.lo; });
  }
  function rangeLookup(ranges, ps) {
    var lo = 0, hi = ranges.length - 1;
    while (lo < hi) { var mid = (lo + hi + 1) >>> 1; if (ranges[mid].lo <= ps) lo = mid; else hi = mid - 1; }
    return ranges[lo].node;
  }
  function fixedAssign(P, nodes) {
    var a = new Uint16Array(P);
    for (var i = 0; i < P; i++) a[i] = i % nodes;
    return a;
  }

  // ---- per-item loads after the mitigations --------------------------------------------
  // Returns a list of "items": every key plus the salted sub-keys of the hottest key.
  function itemLoads(prep, p) {
    var K = prep.K, r = p.readPct / 100, k = Math.max(1, Math.round(p.saltK)), C = Math.min(K, p.cacheTop);
    var load = new Float64Array(K), cacheAbsorbed = 0;
    for (var i = 0; i < K; i++) {
      var reads = prep.w[i] * r, writes = prep.w[i] - reads;
      if (i < C) { cacheAbsorbed += reads; reads = 0; }
      load[i] = reads + writes;
    }
    var subs = [], extraOps = 0;
    if (k > 1) {
      var reads0 = i0reads(prep, p, C), writes0 = prep.w[0] * (1 - r);
      load[0] = 0;
      for (var j = 0; j < k; j++) {
        subs.push({
          h: mix32(prep.h[0] ^ mix32(0xabc + j)),
          pos: (prep.pos[0] + Math.floor(j * K / k)) % K, // salt as a key prefix spreads sub-keys over the key space
          load: writes0 / k + reads0                         // every uncached read fans out to all k sub-keys
        });
      }
      extraOps = reads0 * (k - 1);
    }
    return { load: load, subs: subs, cacheAbsorbed: cacheAbsorbed, extraOps: extraOps };
  }
  function i0reads(prep, p, C) { return C > 0 ? 0 : prep.w[0] * p.readPct / 100; }

  function stats(arr) {
    var max = 0, sum = 0, argmax = 0;
    for (var i = 0; i < arr.length; i++) { sum += arr[i]; if (arr[i] > max) { max = arr[i]; argmax = i; } }
    var mean = sum / arr.length;
    return { max: max, mean: mean, sum: sum, ratio: mean > 0 ? max / mean : 1, argmax: argmax };
  }

  // Place keys and sub-keys for one scheme. Returns per-node load, key counts and the hottest item per node.
  function place(scheme, prep, p, items, ctx) {
    var N = p.nodes, K = prep.K, load = new Float64Array(N), cnt = new Float64Array(N), top = new Float64Array(N), i, n;
    var nodeOf = new Uint16Array(K);
    function lookupKey(i2) {
      if (scheme === "mod") return prep.h[i2] % N;
      if (scheme === "ring") return ringLookup(ctx.ring, ringHash(prep.h[i2]));
      if (scheme === "fixed") return ctx.assign[prep.h[i2] % p.partitions];
      return rangeLookup(ctx.ranges, prep.pos[i2]);
    }
    for (i = 0; i < K; i++) {
      n = lookupKey(i); nodeOf[i] = n;
      cnt[n]++; load[n] += items.load[i];
      if (items.load[i] > top[n]) top[n] = items.load[i];
    }
    items.subs.forEach(function (sk) {
      if (scheme === "mod") n = sk.h % N;
      else if (scheme === "ring") n = ringLookup(ctx.ring, ringHash(sk.h));
      else if (scheme === "fixed") n = ctx.assign[sk.h % p.partitions];
      else n = rangeLookup(ctx.ranges, sk.pos);
      load[n] += sk.load;
      if (sk.load > top[n]) top[n] = sk.load;
    });
    return { load: load, count: cnt, top: top, nodeOf: nodeOf };
  }

  // Load-based splitting of hot ranges: split the hottest range of the hottest node at its load
  // midpoint and hand the upper half to the least-loaded node. A one-key range cannot be split.
  function splitHotRanges(prep, p, items, ranges, maxSplits) {
    var K = prep.K, N = p.nodes, prefix = new Float64Array(K + 1), posLoad = new Float64Array(K), i;
    for (i = 0; i < K; i++) posLoad[prep.pos[i]] += items.load[i];
    items.subs.forEach(function (sk) { posLoad[sk.pos] += sk.load; });
    for (i = 0; i < K; i++) prefix[i + 1] = prefix[i] + posLoad[i];
    function rl(r) { return prefix[r.hi] - prefix[r.lo]; }
    var nodeLoad = new Float64Array(N);
    ranges.forEach(function (r) { nodeLoad[r.node] += rl(r); });
    var done = 0, blocked = false;
    for (var s = 0; s < maxSplits; s++) {
      var hot = 0, cold = 0;
      for (var n = 1; n < N; n++) { if (nodeLoad[n] > nodeLoad[hot]) hot = n; if (nodeLoad[n] < nodeLoad[cold]) cold = n; }
      var best = -1;
      for (i = 0; i < ranges.length; i++) if (ranges[i].node === hot && (best < 0 || rl(ranges[i]) > rl(ranges[best]))) best = i;
      var R = ranges[best];
      if (R.hi - R.lo < 2) { blocked = true; break; }
      var half = prefix[R.lo] + rl(R) / 2, lo = R.lo + 1, hi = R.hi - 1;
      while (lo < hi) { var mid = (lo + hi) >>> 1; if (prefix[mid] < half) lo = mid + 1; else hi = mid; }
      var m = Math.max(R.lo + 1, Math.min(R.hi - 1, lo));
      // pick the side that makes the two halves closest to equal
      if (m - 1 > R.lo && Math.abs(prefix[m - 1] - half) < Math.abs(prefix[m] - half)) m = m - 1;
      var upper = { lo: m, hi: R.hi, node: cold }, upLoad = rl(upper);
      if (cold === hot || nodeLoad[cold] + upLoad >= nodeLoad[hot]) {
        // moving the upper half would just make a new hottest node; try the lower half instead
        var lower = { lo: R.lo, hi: m }, loLoad = rl(lower);
        if (cold === hot || nodeLoad[cold] + Math.min(upLoad, loLoad) >= nodeLoad[hot]) { blocked = true; break; }
        if (loLoad < upLoad) { ranges.splice(best, 1, { lo: R.lo, hi: m, node: cold }, { lo: m, hi: R.hi, node: hot }); nodeLoad[hot] -= loLoad; nodeLoad[cold] += loLoad; done++; continue; }
      }
      ranges.splice(best, 1, { lo: R.lo, hi: m, node: hot }, upper);
      nodeLoad[hot] -= upLoad; nodeLoad[cold] += upLoad;
      done++;
    }
    return { ranges: ranges, splits: done, blocked: blocked };
  }

  // ---- rebalancing: fraction of keys (and load) whose node changes --------------------
  function movedFraction(prep, before, after) {
    var K = prep.K, mk = 0, ml = 0;
    for (var i = 0; i < K; i++) if (before[i] !== after[i]) { mk++; ml += prep.w[i]; }
    return { keys: mk / K, load: ml };
  }
  function nodeOfAll(prep, fn) {
    var out = new Uint16Array(prep.K);
    for (var i = 0; i < prep.K; i++) out[i] = fn(i);
    return out;
  }

  function rebalance(scheme, prep, p, ctx, base, dir) {
    var N = p.nodes, N2 = N + dir;
    if (N2 < 1) return { keys: NaN, load: NaN, expected: NaN };
    var after, expected;
    if (scheme === "mod") {
      after = nodeOfAll(prep, function (i) { return prep.h[i] % N2; });
      expected = dir > 0 ? N / (N + 1) : (N - 1) / N;
    } else if (scheme === "ring") {
      var ring2 = buildRing(N2, p.vnodes, prep.salt);
      after = nodeOfAll(prep, function (i) { return ringLookup(ring2, ringHash(prep.h[i])); });
      expected = dir > 0 ? 1 / (N + 1) : 1 / N;
    } else if (scheme === "fixed") {
      var P = p.partitions, a2 = Uint16Array.from(ctx.assign), owned = [], n, i;
      for (n = 0; n < Math.max(N, N2); n++) owned.push([]);
      for (i = 0; i < P; i++) owned[a2[i]].push(i);
      if (dir > 0) {
        // the new node steals whole partitions from the fullest nodes until it has its fair share
        var want = Math.floor(P / N2);
        for (var t = 0; t < want; t++) {
          var donor = 0;
          for (n = 1; n < N; n++) if (owned[n].length > owned[donor].length) donor = n;
          if (owned[donor].length <= 1) break;
          var part = owned[donor].pop(); a2[part] = N; owned[N].push(part);
        }
      } else {
        // the removed node's partitions go to whichever remaining node has the fewest
        owned[N - 1].slice().forEach(function (part) {
          var dst = 0;
          for (n = 1; n < N - 1; n++) if (owned[n].length < owned[dst].length) dst = n;
          a2[part] = dst; owned[dst].push(part);
        });
      }
      after = nodeOfAll(prep, function (i2) { return a2[prep.h[i2] % P]; });
      expected = dir > 0 ? Math.floor(P / N2) / P : 1 / N;
    } else {
      var rs = ctx.ranges.map(function (r) { return { lo: r.lo, hi: r.hi, node: r.node }; });
      if (dir > 0) {
        // the busiest range splits at its load midpoint and the new node takes the upper half
        var prefix = new Float64Array(prep.K + 1), posLoad = new Float64Array(prep.K), j;
        for (j = 0; j < prep.K; j++) posLoad[prep.pos[j]] += prep.w[j];
        for (j = 0; j < prep.K; j++) prefix[j + 1] = prefix[j] + posLoad[j];
        var bi = 0;
        for (j = 1; j < rs.length; j++) if (prefix[rs[j].hi] - prefix[rs[j].lo] > prefix[rs[bi].hi] - prefix[rs[bi].lo]) bi = j;
        var R = rs[bi];
        if (R.hi - R.lo >= 2) {
          var half = (prefix[R.lo] + prefix[R.hi]) / 2, m = R.lo + 1;
          while (m < R.hi - 1 && prefix[m] < half) m++;
          rs.splice(bi, 1, { lo: R.lo, hi: m, node: R.node }, { lo: m, hi: R.hi, node: N });
        }
        expected = NaN;
      } else {
        // the removed node's ranges are merged into the neighboring range's node
        for (j = 0; j < rs.length; j++) if (rs[j].node === N - 1) {
          var nb = j > 0 ? rs[j - 1].node : -1;
          if (nb < 0 || nb === N - 1) { for (var q = j + 1; q < rs.length; q++) if (rs[q].node !== N - 1) { nb = rs[q].node; break; } }
          if (nb < 0 || nb === N - 1) nb = 0;
          rs[j].node = nb;
        }
        expected = 1 / N;
      }
      after = nodeOfAll(prep, function (i3) { return rangeLookup(rs, prep.pos[i3]); });
    }
    var mv = movedFraction(prep, base, after);
    mv.expected = expected;
    return mv;
  }

  function evaluate(prep, p, opts) {
    opts = opts || {};
    var items = itemLoads(prep, p);
    var ctx = {
      ring: buildRing(p.nodes, p.vnodes, prep.salt),
      assign: fixedAssign(p.partitions, p.nodes),
      ranges: equalRanges(prep.K, p.nodes)
    };
    var split = { splits: 0, blocked: false };
    if (p.rangeSplits > 0) { split = splitHotRanges(prep, p, items, ctx.ranges, p.rangeSplits); ctx.ranges = split.ranges; }
    var out = { params: p, items: items, split: split, schemes: {} };
    SCHEMES.forEach(function (sc) {
      var pl = place(sc.key, prep, p, items, ctx);
      var ls = stats(pl.load), cs = stats(pl.count);
      var r = { load: pl.load, count: pl.count, top: pl.top, loadStats: ls, countStats: cs };
      if (opts.rebalance !== false) {
        r.add = rebalance(sc.key, prep, p, ctx, pl.nodeOf, +1);
        r.remove = p.nodes > 1 ? rebalance(sc.key, prep, p, ctx, pl.nodeOf, -1) : { keys: NaN, load: NaN, expected: NaN };
      }
      out.schemes[sc.key] = r;
    });
    out.hotKeyShare = prep.w[0];
    out.backendTotal = 0;
    for (var i = 0; i < prep.K; i++) out.backendTotal += items.load[i];
    items.subs.forEach(function (sk) { out.backendTotal += sk.load; });
    return out;
  }

  // Share of total traffic taken by the single hottest key under Zipf(s) over K keys.
  function zipfTopShare(K, s) {
    var sum = 0;
    for (var i = 1; i <= K; i++) sum += Math.pow(i, -s);
    return 1 / sum;
  }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;

  S.onReady("lab-sharding", function (root) {
    var ID = "#lab-sharding";
    S.injectStyle("sd-style-sharding", [
      ID + "{--sh-bar:#1e88e5;--sh-hot:#e53935;--sh-mean:var(--md-default-fg-color);}",
      "[data-md-color-scheme='slate'] " + ID + "{--sh-bar:#90caf9;--sh-hot:#ef9a9a;}",
      ID + " fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .6rem;padding:.4rem .7rem;}",
      ID + " legend{font-weight:600;padding:0 .3rem;}",
      ID + " .sh-text{fill:var(--md-default-fg-color);fill-opacity:.75;font-size:10px;font-family:var(--md-code-font-family);}",
      ID + " .sh-title{fill:var(--md-default-fg-color);font-size:12px;font-weight:600;}",
      ID + " .sh-axis{stroke:var(--md-default-fg-color);stroke-opacity:.35;}",
      ID + " .sh-grid{stroke:var(--md-default-fg-color);stroke-opacity:.08;}",
      ID + " .sh-mean{stroke:var(--sh-mean);stroke-opacity:.7;stroke-dasharray:5 4;stroke-width:1.3;}",
      ID + " .sh-bar{fill:var(--sh-bar);fill-opacity:.75;}",
      ID + " .sh-hot{fill:var(--sh-hot);}",
      ID + " .sh-sw{display:inline-block;width:.9em;height:.9em;border-radius:2px;vertical-align:middle;margin-right:.3em;}",
      ID + " .sh-caption{font-size:.65rem;opacity:.8;margin:.2rem 0 0;}",
      ID + " .sh-msg{margin:.4rem 0;font-weight:600;}",
      ID + " .sh-scroll{overflow-x:auto;}",
      ID + " tr.sh-sel td{font-weight:700;}"
    ].join("\n"));

    var KEYS = [100, 1000, 10000, 100000, 1000000];
    var VN = [1, 2, 4, 8, 16, 32, 64, 128, 256];
    var PARTS = [16, 32, 64, 128, 256, 1024, 4096];
    var CACHE = [0, 1, 10, 100, 1000];
    var SALT = [1, 2, 4, 8, 16, 32, 64];
    function idxOf(list, v) { var i = list.indexOf(v); return i < 0 ? 0 : i; }
    function pct(v, d) { return isFinite(v) ? (v * 100).toFixed(d === undefined ? 1 : d) + "%" : "–"; }
    function box(title, items) {
      var fs = S.el("fieldset", {}, [S.el("legend", { text: title })]);
      var row = S.el("div", { class: "sd-controls" });
      items.forEach(function (it) { row.appendChild(it.wrap || it); });
      fs.appendChild(row);
      return fs;
    }

    var seed = 7, c = {}, lastMsg = "";
    c.keys = S.slider("Key-space size", { min: 0, max: KEYS.length - 1, value: idxOf(KEYS, 100000), format: function (i) { return S.fmt(KEYS[i], 0) + " keys"; } }, schedule);
    c.skew = S.slider("Zipf skew s", { min: 0, max: 1.5, step: 0.05, value: 1, format: function (v) { return v.toFixed(2) + (v === 0 ? " (uniform)" : ""); } }, schedule);
    c.order = S.el("select", { "aria-label": "Key order for range partitioning", onchange: schedule }, [
      S.el("option", { value: "random", text: "Key order: unrelated to popularity (e.g. user IDs)" }),
      S.el("option", { value: "recent", text: "Key order: hot keys adjacent (e.g. timestamps, newest hottest)" })
    ]);
    c.nodes = S.slider("Nodes N", { min: 2, max: 64, value: 10 }, schedule);
    c.vnodes = S.slider("Virtual nodes per node", { min: 0, max: VN.length - 1, value: idxOf(VN, 16), format: function (i) { return String(VN[i]); } }, schedule);
    c.parts = S.slider("Fixed partitions P", { min: 0, max: PARTS.length - 1, value: idxOf(PARTS, 256), format: function (i) { return String(PARTS[i]); } }, schedule);
    c.read = S.slider("Reads", { min: 0, max: 100, step: 5, value: 90, format: function (v) { return v + "% (writes " + (100 - v) + "%)"; } }, schedule);
    c.cache = S.slider("Cache the hottest", { min: 0, max: CACHE.length - 1, value: 0, format: function (i) { return CACHE[i] === 0 ? "off" : S.fmt(CACHE[i], 0) + (CACHE[i] === 1 ? " key" : " keys"); } }, schedule);
    c.salt = S.slider("Salt the hottest key into", { min: 0, max: SALT.length - 1, value: 0, format: function (i) { return SALT[i] === 1 ? "off" : SALT[i] + " sub-keys"; } }, schedule);
    c.splits = S.slider("Load-based range splits", { min: 0, max: 64, value: 0, format: function (v) { return v === 0 ? "off" : "up to " + v; } }, schedule);
    c.show = S.el("select", { "aria-label": "Scheme shown in the chart", onchange: draw }, SCHEMES.map(function (sc) { return S.el("option", { value: sc.key, text: "Chart: " + sc.name }); }));
    c.show.value = "ring";

    root.appendChild(box("Keys and traffic", [c.keys, c.skew, c.read, c.order]));
    root.appendChild(box("Cluster and schemes", [c.nodes, c.vnodes, c.parts]));
    root.appendChild(box("Hot-key mitigations", [c.cache, c.salt, c.splits]));

    var msg = S.el("p", { class: "sh-msg", "aria-live": "polite" });
    function changeNodes(dir) {
      return function () {
        if (!res) return;
        var N = res.params.nodes, N2 = N + dir;
        if (N2 < 2 || N2 > 64) return;
        var parts = SCHEMES.map(function (sc) { var m = res.schemes[sc.key][dir > 0 ? "add" : "remove"]; return sc.name + " moved " + pct(m.keys); });
        lastMsg = (dir > 0 ? "Added" : "Removed") + " a node (" + N + " → " + N2 + "): " + parts.join("; ") + " of keys.";
        c.nodes.set(N2);
        update();
      };
    }
    function preset(v) {
      return function () {
        var d = { keys: 100000, skew: 1, order: "random", nodes: 10, vnodes: 16, parts: 256, read: 90, cache: 0, salt: 1, splits: 0, show: "ring" };
        Object.keys(v).forEach(function (k) { d[k] = v[k]; });
        c.keys.set(idxOf(KEYS, d.keys)); c.skew.set(d.skew); c.order.value = d.order; c.nodes.set(d.nodes);
        c.vnodes.set(idxOf(VN, d.vnodes)); c.parts.set(idxOf(PARTS, d.parts)); c.read.set(d.read);
        c.cache.set(idxOf(CACHE, d.cache)); c.salt.set(idxOf(SALT, d.salt)); c.splits.set(d.splits); c.show.value = d.show;
        lastMsg = "";
        update();
      };
    }
    var seedOut = S.el("span", { class: "sh-caption" });
    root.appendChild(S.el("div", { class: "sd-controls" }, [
      S.button("+ Add a node", changeNodes(1)),
      S.button("− Remove a node", changeNodes(-1)),
      S.button("Preset: defaults", preset({}), "sd-secondary"),
      S.button("Preset: celebrity key (s = 1.3)", preset({ skew: 1.3 }), "sd-secondary"),
      S.button("Preset: timestamp keys", preset({ order: "recent", show: "range" }), "sd-secondary"),
      S.button("Reseed hashes", function () { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; prep = null; lastMsg = ""; update(); }, "sd-secondary"),
      seedOut
    ]));
    root.appendChild(msg);
    var statsEl = S.el("div", { class: "sd-grid", "aria-live": "polite" });
    root.appendChild(statsEl);
    root.appendChild(S.el("div", { class: "sd-controls" }, [c.show]));
    var chart = S.svg("svg", { class: "sd-canvas", viewBox: "0 0 760 260", role: "img", "aria-label": "Requests per second on each node for the selected scheme" });
    root.appendChild(chart);
    root.appendChild(S.el("p", { class: "sh-caption" }, [
      S.el("span", { class: "sh-sw", style: "background:var(--sh-bar);opacity:.75" }), "load on the node   ",
      S.el("span", { class: "sh-sw", style: "background:var(--sh-hot)" }), "the single hottest key or sub-key on that node   ",
      "dashed: mean load"
    ]));
    var table = S.el("table", { class: "sd-table" });
    root.appendChild(S.el("div", { class: "sh-scroll" }, [table]));
    var note = S.el("p", { class: "sh-caption" });
    root.appendChild(note);

    var prep = null, res = null, timer = null;
    function readParams() {
      var p = defaultParams();
      p.keys = KEYS[c.keys.value()]; p.skew = c.skew.value(); p.keyOrder = c.order.value; p.nodes = c.nodes.value();
      p.vnodes = VN[c.vnodes.value()]; p.partitions = PARTS[c.parts.value()]; p.readPct = c.read.value();
      p.cacheTop = CACHE[c.cache.value()]; p.saltK = SALT[c.salt.value()]; p.rangeSplits = c.splits.value(); p.seed = seed;
      return p;
    }
    function schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; if (document.body.contains(root)) { lastMsg = ""; update(); } }, 60);
    }
    function update() {
      var p = readParams();
      if (!prep || prep.K !== p.keys || prep.s !== p.skew || prep.seed !== p.seed || prep.keyOrder !== p.keyOrder) prep = prepare(p.keys, p.skew, p.seed, p.keyOrder);
      res = evaluate(prep, p);
      seedOut.textContent = "hash seed " + seed + " · " + S.fmt(p.totalRps, 0) + " requests/s in total";
      msg.textContent = lastMsg;
      renderStats(); draw(); renderTable();
    }

    function stat(label, value, cls) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value" + (cls ? " " + cls : ""), text: value })]);
    }
    function renderStats() {
      var p = res.params, it = res.items, sel = res.schemes[c.show.value];
      while (statsEl.firstChild) statsEl.removeChild(statsEl.firstChild);
      var fair = res.hotKeyShare * p.nodes, ratio = sel.loadStats.ratio;
      [
        stat("Hottest key's share of traffic", pct(res.hotKeyShare, 2)),
        stat("Hottest key vs one node's fair share", fair.toFixed(2) + "×", fair >= 1 ? "sd-bad" : (fair > 0.5 ? "sd-warn" : "sd-ok")),
        stat("Max / mean node load (chart)", ratio.toFixed(2) + "×", ratio > 2 ? "sd-bad" : (ratio > 1.3 ? "sd-warn" : "sd-ok")),
        stat("Busiest node (chart)", S.fmt(sel.loadStats.max * p.totalRps, 1) + " req/s"),
        stat("Reads absorbed by the cache", pct(it.cacheAbsorbed)),
        stat("Extra shard ops from salting (read fan-out)", "+" + pct(it.extraOps)),
        stat("Load reaching the shards", pct(res.backendTotal, 1))
      ].forEach(function (s) { statsEl.appendChild(s); });
    }

    function draw() {
      if (!res) return;
      while (chart.firstChild) chart.removeChild(chart.firstChild);
      var p = res.params, sc = res.schemes[c.show.value], N = p.nodes;
      var W = 760, H = 260, L = 64, R = 10, T = 24, B = 30, w = W - L - R, h = H - T - B;
      var max = Math.max(sc.loadStats.max, sc.loadStats.mean * 1.5) * 1.05 * p.totalRps;
      var y = function (v) { return T + h - v / max * h; };
      var name = SCHEMES.filter(function (s) { return s.key === c.show.value; })[0].name;
      chart.appendChild(S.svg("text", { x: L, y: 14, class: "sh-title", text: "Requests/s per node: " + name + " (max/mean " + sc.loadStats.ratio.toFixed(2) + "×)" }));
      [0, 0.25, 0.5, 0.75, 1].forEach(function (f) {
        chart.appendChild(S.svg("line", { x1: L, x2: W - R, y1: y(max * f), y2: y(max * f), class: "sh-grid" }));
        chart.appendChild(S.svg("text", { x: L - 4, y: y(max * f) + 3, "text-anchor": "end", class: "sh-text", text: S.fmt(max * f, 1) }));
      });
      var bw = w / N, gap = Math.min(4, bw * 0.2);
      for (var n = 0; n < N; n++) {
        var v = sc.load[n] * p.totalRps, hot = Math.min(sc.top[n], sc.load[n]) * p.totalRps, x = L + n * bw + gap / 2;
        chart.appendChild(S.svg("rect", { x: x.toFixed(1), y: y(v).toFixed(1), width: Math.max(1, bw - gap).toFixed(1), height: Math.max(0, T + h - y(v)).toFixed(1), class: "sh-bar" }));
        chart.appendChild(S.svg("rect", { x: x.toFixed(1), y: y(hot).toFixed(1), width: Math.max(1, bw - gap).toFixed(1), height: Math.max(0, T + h - y(hot)).toFixed(1), class: "sh-hot" }));
        if (N <= 32 || n % 4 === 0) chart.appendChild(S.svg("text", { x: (x + (bw - gap) / 2).toFixed(1), y: H - B + 13, "text-anchor": "middle", class: "sh-text", text: String(n) }));
      }
      var ym = y(sc.loadStats.mean * p.totalRps);
      chart.appendChild(S.svg("line", { x1: L, x2: W - R, y1: ym, y2: ym, class: "sh-mean" }));
      chart.appendChild(S.svg("line", { x1: L, x2: W - R, y1: T + h, y2: T + h, class: "sh-axis" }));
      chart.appendChild(S.svg("text", { x: L + w / 2, y: H - 3, "text-anchor": "middle", class: "sh-text", text: "node" }));
    }

    function renderTable() {
      var p = res.params;
      while (table.firstChild) table.removeChild(table.firstChild);
      table.appendChild(S.el("thead", {}, S.el("tr", {}, ["Scheme", "Max/mean load", "Busiest node (req/s)", "Max/mean keys stored", "Add a node: what moves", "Remove a node: what moves"].map(function (t) { return S.el("th", { scope: "col", text: t }); }))));
      var tb = S.el("tbody");
      SCHEMES.forEach(function (sc) {
        var r = res.schemes[sc.key];
        function mv(m) { return pct(m.keys) + " of keys, " + pct(m.load) + " of traffic" + (isFinite(m.expected) ? " (expected " + pct(m.expected) + ")" : " (one range split)"); }
        tb.appendChild(S.el("tr", { class: sc.key === c.show.value ? "sh-sel" : null }, [
          S.el("td", { text: sc.name + (sc.key === "ring" ? ", " + p.vnodes + " vnodes" : sc.key === "fixed" ? ", P = " + p.partitions : "") }),
          S.el("td", { text: r.loadStats.ratio.toFixed(2) + "×" }),
          S.el("td", { text: S.fmt(r.loadStats.max * p.totalRps, 1) }),
          S.el("td", { text: r.countStats.ratio.toFixed(2) + "×" }),
          S.el("td", { text: mv(r.add) }),
          S.el("td", { text: mv(r.remove) })
        ]));
      });
      table.appendChild(tb);
      var sp = res.split;
      note.textContent = "Keys follow a Zipf distribution: the key ranked i gets traffic proportional to 1/i^" + p.skew.toFixed(2) + ". " +
        "Range partitioning starts with " + p.nodes + " ranges holding equal numbers of keys" +
        (p.rangeSplits > 0 ? "; load-based splitting made " + sp.splits + " split" + (sp.splits === 1 ? "" : "s") + (sp.blocked ? " and then stopped: the hottest range is a single key (or moving either half would only create a new hottest node)" : "") : "") + ". " +
        "Adding a node: mod N rehashes everything; consistent hashing adds the new node's virtual nodes to the ring; fixed partitions hand whole partitions to the new node; range partitioning splits the busiest range and moves its upper half. " +
        "Removing a node removes the highest-numbered one. Salted sub-keys use a prefix, so they spread across ranges too; every uncached read of the salted key must read all sub-keys. Cached keys' reads never reach a shard; writes still do.";
    }

    update();
  });
})();
