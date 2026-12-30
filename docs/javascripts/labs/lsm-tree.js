/* Lab: LSM-tree with leveled vs size-tiered compaction, write/read/space amplification and Bloom filters.
   Pure logic lives between CORE-BEGIN / CORE-END so it can be tested in Node. */
(function () {
  "use strict";

  /* CORE-BEGIN */
  var VAL_BYTES = 100, TOMB_BYTES = 24, MAX_LEVELS = 7;

  // ---- per-SSTable Bloom filter (double hashing, same scheme as the Bloom filter lab) ----
  function bloomBuild(keys, bitsPerKey, hash) {
    if (!bitsPerKey || !keys.length) return null;
    var m = Math.max(64, Math.ceil(keys.length * bitsPerKey));
    var b = { m: m, k: Math.max(1, Math.round(bitsPerKey * Math.LN2)), bits: new Uint8Array(m) };
    for (var i = 0; i < keys.length; i++) {
      var h1 = hash("b1:" + keys[i]) % m, h2 = 1 + hash("b2:" + keys[i]) % (m - 1);
      for (var j = 0; j < b.k; j++) b.bits[(h1 + j * h2) % m] = 1;
    }
    return b;
  }
  function bloomHas(b, key, hash) {
    var h1 = hash("b1:" + key) % b.m, h2 = 1 + hash("b2:" + key) % (b.m - 1);
    for (var j = 0; j < b.k; j++) if (!b.bits[(h1 + j * h2) % b.m]) return false;
    return true;
  }

  function entryBytes(e) { return e.del ? TOMB_BYTES : VAL_BYTES; }
  function findIn(t, key) {
    var lo = 0, hi = t.entries.length - 1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1, k = t.entries[mid].key;
      if (k === key) return t.entries[mid];
      if (k < key) lo = mid + 1; else hi = mid - 1;
    }
    return null;
  }
  function covers(t, key) { return key >= t.min && key <= t.max; }
  function byMin(a, b) { return a.min - b.min; }
  function byNewest(a, b) { return b.maxSeq - a.maxSeq; }

  // o: {strategy: "leveled"|"tiered", fanout, memEntries, sstEntries, l0Trigger, tierMin, bitsPerKey, hash}
  function LSM(o) {
    this.o = {
      strategy: o.strategy || "leveled", fanout: o.fanout || 10, memEntries: o.memEntries || 50,
      sstEntries: o.sstEntries || 50, l0Trigger: o.l0Trigger || 4, tierMin: o.tierMin || 4,
      bitsPerKey: o.bitsPerKey === undefined ? 10 : o.bitsPerKey, hash: o.hash
    };
    this.seq = 0; this.nextId = 0;
    this.mem = new Map();
    this.latest = new Map();          // ground truth: key -> newest entry (for live-data size)
    this.liveCount = 0;
    this.levels = [];                 // leveled: levels[0] = L0 (newest first), levels[i] sorted by key
    for (var i = 0; i < MAX_LEVELS; i++) this.levels.push([]);
    this.tables = [];                 // size-tiered: all tables, newest first
    this.cursor = [];
    this.userBytes = 0; this.walBytes = 0; this.flushBytes = 0; this.compactBytes = 0;
    this.flushes = 0; this.compactions = 0; this.trivialMoves = 0; this.tombsDropped = 0; this.shadowDropped = 0;
    this.log = [];
  }
  LSM.prototype.note = function (s) { this.log.push(s); if (this.log.length > 60) this.log.shift(); };
  LSM.prototype.makeTable = function (entries, level) {
    var bytes = 0, tombs = 0, maxSeq = 0, minSeq = Infinity, keys = new Array(entries.length);
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      bytes += entryBytes(e); if (e.del) tombs++;
      if (e.seq > maxSeq) maxSeq = e.seq; if (e.seq < minSeq) minSeq = e.seq;
      keys[i] = e.key;
    }
    return { id: ++this.nextId, level: level, entries: entries, min: entries[0].key, max: entries[entries.length - 1].key,
      bytes: bytes, tombs: tombs, maxSeq: maxSeq, minSeq: minSeq, bloom: bloomBuild(keys, this.o.bitsPerKey, this.o.hash) };
  };
  LSM.prototype.allTables = function () {
    if (this.o.strategy === "tiered") return this.tables.slice();
    var out = [];
    this.levels.forEach(function (l) { out = out.concat(l); });
    return out;
  };
  LSM.prototype.put = function (key, val) { return this.write(key, false, val); };
  LSM.prototype.del = function (key) { return this.write(key, true); };
  LSM.prototype.write = function (key, del, val) {
    this.seq++;
    var e = { key: key, seq: this.seq, del: !!del, val: del ? null : (val === undefined ? "v" + this.seq : val) };
    var b = entryBytes(e);
    this.userBytes += b; this.walBytes += b;
    var prev = this.latest.get(key);
    if (prev && !prev.del) this.liveCount--;
    if (!e.del) this.liveCount++;
    this.latest.set(key, e);
    this.mem.set(key, e);
    if (this.mem.size >= this.o.memEntries) this.flush();
    return e;
  };
  LSM.prototype.flush = function () {
    if (!this.mem.size) return;
    var entries = Array.from(this.mem.values()).sort(function (a, b) { return a.key - b.key; });
    var t = this.makeTable(entries, 0);
    this.flushBytes += t.bytes; this.flushes++;
    this.mem.clear();               // the WAL segment for this memtable can now be deleted
    this.note("flush: memtable → SST #" + t.id + " (" + entries.length + " entries)");
    if (this.o.strategy === "tiered") { this.tables.unshift(t); this.compactTiered(); }
    else { this.levels[0].unshift(t); this.compactLeveled(); }
  };

  // Merge input tables: keep only the newest version of each key; drop a tombstone when no table outside
  // the merge still holds an older version of that key (otherwise the old value would reappear).
  LSM.prototype.merge = function (inputs) {
    var inSet = new Set(inputs), outside = this.allTables().filter(function (t) { return !inSet.has(t); });
    var best = new Map(), total = 0;
    inputs.forEach(function (t) {
      t.entries.forEach(function (e) { total++; var b = best.get(e.key); if (!b || e.seq > b.seq) best.set(e.key, e); });
    });
    var keys = Array.from(best.keys()).sort(function (a, b) { return a - b; }), out = [], dropped = 0;
    for (var i = 0; i < keys.length; i++) {
      var e = best.get(keys[i]);
      if (e.del) {
        var older = false;
        for (var j = 0; j < outside.length && !older; j++) {
          if (covers(outside[j], e.key)) { var f = findIn(outside[j], e.key); if (f && f.seq < e.seq) older = true; }
        }
        if (!older) { dropped++; continue; }
      }
      out.push(e);
    }
    this.tombsDropped += dropped;
    this.shadowDropped += total - keys.length;
    return { out: out, dropped: dropped, shadowed: total - keys.length };
  };
  LSM.prototype.split = function (entries, level) {
    var out = [], n = this.o.sstEntries;
    for (var i = 0; i < entries.length; i += n) out.push(this.makeTable(entries.slice(i, i + n), level));
    return out;
  };
  LSM.prototype.levelBytes = function (i) { return this.levels[i].reduce(function (s, t) { return s + t.bytes; }, 0); };
  LSM.prototype.levelTarget = function (i) {
    if (i === 0) return Infinity;
    return this.o.l0Trigger * this.o.memEntries * VAL_BYTES * Math.pow(this.o.fanout, i - 1);
  };
  LSM.prototype.compactLeveled = function () {
    for (var guard = 0; guard < 10000; guard++) {
      if (this.levels[0].length >= this.o.l0Trigger) { this.compactInto(0, this.levels[0].slice(), 1); continue; }
      var did = false;
      for (var i = 1; i < MAX_LEVELS - 1; i++) {
        if (this.levelBytes(i) > this.levelTarget(i)) {
          var lv = this.levels[i], cur = this.cursor[i] === undefined ? -1 : this.cursor[i], pick = lv[0];
          for (var j = 0; j < lv.length; j++) if (lv[j].min > cur) { pick = lv[j]; break; }
          this.cursor[i] = pick.max;
          this.compactInto(i, [pick], i + 1);
          did = true; break;
        }
      }
      if (!did) break;
    }
  };
  LSM.prototype.compactInto = function (src, inputs, dst) {
    var lo = Infinity, hi = -Infinity;
    inputs.forEach(function (t) { lo = Math.min(lo, t.min); hi = Math.max(hi, t.max); });
    var over = this.levels[dst].filter(function (t) { return t.max >= lo && t.min <= hi; });
    var inSet = new Set(inputs);
    var sorted = inputs.slice().sort(byMin), disjoint = true;
    for (var i = 1; i < sorted.length; i++) if (sorted[i].min <= sorted[i - 1].max) disjoint = false;
    if (!over.length && disjoint) {
      // trivial move: no overlap below, so the file is re-linked into the next level without rewriting it
      this.levels[src] = this.levels[src].filter(function (t) { return !inSet.has(t); });
      inputs.forEach(function (t) { t.level = dst; });
      this.levels[dst] = this.levels[dst].concat(inputs).sort(byMin);
      this.trivialMoves += inputs.length;
      this.note("trivial move: " + inputs.length + " SST(s) L" + src + " → L" + dst + " (no rewrite)");
      return;
    }
    var res = this.merge(inputs.concat(over));
    var outs = this.split(res.out, dst), overSet = new Set(over), written = 0;
    outs.forEach(function (t) { written += t.bytes; });
    this.levels[src] = this.levels[src].filter(function (t) { return !inSet.has(t); });
    this.levels[dst] = this.levels[dst].filter(function (t) { return !overSet.has(t); }).concat(outs).sort(byMin);
    this.compactBytes += written; this.compactions++;
    this.note("compact L" + src + "→L" + dst + ": " + inputs.length + "+" + over.length + " SSTs in, " + outs.length + " out, " +
      (written / 1000).toFixed(1) + " KB written" + (res.dropped ? ", " + res.dropped + " tombstone(s) purged" : ""));
  };
  LSM.prototype.tierOf = function (t) {
    var r = t.bytes / (this.o.memEntries * VAL_BYTES);
    return r <= 1 ? 0 : Math.max(0, Math.floor(Math.log(r) / Math.log(this.o.tierMin) + 0.5));
  };
  LSM.prototype.compactTiered = function () {
    for (var guard = 0; guard < 10000; guard++) {
      var buckets = {}, self = this;
      this.tables.forEach(function (t) { var k = self.tierOf(t); (buckets[k] = buckets[k] || []).push(t); });
      var tiers = Object.keys(buckets).map(Number).sort(function (a, b) { return a - b; }), pickTier = null;
      for (var i = 0; i < tiers.length; i++) if (buckets[tiers[i]].length >= this.o.tierMin) { pickTier = tiers[i]; break; }
      if (pickTier === null) break;
      var inputs = buckets[pickTier], inSet = new Set(inputs);
      var res = this.merge(inputs);
      this.tables = this.tables.filter(function (t) { return !inSet.has(t); });
      if (res.out.length) {
        var t = this.makeTable(res.out, 0);
        this.compactBytes += t.bytes;
        this.tables.push(t);
        this.note("compact tier " + pickTier + ": " + inputs.length + " SSTs → SST #" + t.id + " (tier " + this.tierOf(t) + ", " +
          (t.bytes / 1000).toFixed(1) + " KB written" + (res.dropped ? ", " + res.dropped + " tombstone(s) purged" : "") + ")");
      }
      this.tables.sort(byNewest);
      this.compactions++;
    }
  };
  // Major compaction: merge everything into one sorted run; every tombstone can be purged.
  LSM.prototype.fullCompaction = function () {
    this.flush();
    var all = this.allTables();
    if (!all.length) return;
    var res = this.merge(all), written = 0;
    if (this.o.strategy === "tiered") {
      this.tables = res.out.length ? [this.makeTable(res.out, 0)] : [];
      this.tables.forEach(function (t) { written += t.bytes; });
    } else {
      var deepest = 1;
      for (var i = 1; i < MAX_LEVELS; i++) if (this.levels[i].length) deepest = i;
      for (var j = 0; j < MAX_LEVELS; j++) this.levels[j] = [];
      this.levels[deepest] = this.split(res.out, deepest);
      this.levels[deepest].forEach(function (t) { written += t.bytes; });
    }
    this.compactBytes += written; this.compactions++;
    this.note("full compaction: " + all.length + " SSTs merged, " + res.dropped + " tombstone(s) purged, " + (written / 1000).toFixed(1) + " KB written");
  };

  // Point lookup. Returns the probe path: which SSTables were skipped by a Bloom filter and which were read.
  LSM.prototype.get = function (key, useBloom) {
    var res = { key: key, probes: [], entry: null, from: null, disk: 0 };
    if (this.mem.has(key)) { res.entry = this.mem.get(key); res.from = "memtable"; return res; }
    var hash = this.o.hash, self = this;
    function probe(t) {
      if (useBloom && t.bloom && !bloomHas(t.bloom, key, hash)) { res.probes.push({ t: t, skipped: true, hit: false }); return null; }
      var f = findIn(t, key);
      res.disk++;
      res.probes.push({ t: t, skipped: false, hit: !!f });
      return f;
    }
    if (this.o.strategy === "tiered") {
      // tables can overlap in time, so read newest-first and stop once no remaining table can hold a newer version
      var cands = this.tables.filter(function (t) { return covers(t, key); }).sort(byNewest), best = null, bestT = null;
      for (var i = 0; i < cands.length; i++) {
        if (best && best.seq > cands[i].maxSeq) break;
        var f = probe(cands[i]);
        if (f && (!best || f.seq > best.seq)) { best = f; bestT = cands[i]; }
      }
      res.entry = best; res.from = bestT;
      return res;
    }
    var order = this.levels[0].filter(function (t) { return covers(t, key); });
    for (var lv = 1; lv < MAX_LEVELS; lv++) {
      var l = self.levels[lv];
      for (var j = 0; j < l.length; j++) if (covers(l[j], key)) { order.push(l[j]); break; }
    }
    for (var k = 0; k < order.length; k++) {
      var g = probe(order[k]);
      if (g) { res.entry = g; res.from = order[k]; break; }
    }
    return res;
  };
  // SSTables a range scan [lo, hi] must open: Bloom filters cannot help a scan.
  LSM.prototype.rangeTables = function (lo, hi) {
    return this.allTables().filter(function (t) { return t.max >= lo && t.min <= hi; }).length;
  };
  LSM.prototype.stats = function () {
    var disk = 0, tombs = 0, entries = 0, tables = this.allTables();
    tables.forEach(function (t) { disk += t.bytes; tombs += t.tombs; entries += t.entries.length; });
    var live = this.liveCount * VAL_BYTES, u = this.userBytes || 1;
    return {
      user: this.userBytes, wal: this.walBytes, flush: this.flushBytes, compact: this.compactBytes,
      written: this.walBytes + this.flushBytes + this.compactBytes,
      wa: this.userBytes ? (this.walBytes + this.flushBytes + this.compactBytes) / u : 0,
      waNoWal: this.userBytes ? (this.flushBytes + this.compactBytes) / u : 0,
      disk: disk, tombs: tombs, entries: entries, live: live, liveKeys: this.liveCount,
      sa: live ? disk / live : (disk ? Infinity : 0), tables: tables.length, mem: this.mem.size
    };
  };

  // Average SSTables read per point lookup, over a deterministic sample of present and absent keys.
  // Workloads write even key ids, so odd ids are never present unless written by hand.
  function readAmp(sim, keyspace, sampleSize) {
    var n = sampleSize || 200, live = [];
    sim.latest.forEach(function (e, k) { if (!e.del) live.push(k); });
    live.sort(function (a, b) { return a - b; });
    var present = [], absent = [];
    if (live.length) { var step = Math.max(1, Math.floor(live.length / n)); for (var i = 0; i < live.length && present.length < n; i += step) present.push(live[i]); }
    var maxId = keyspace * 2;
    for (var j = 0; j < n; j++) { var a = 2 * Math.floor((j + 0.5) * keyspace / n) + 1; if (a < maxId && !sim.latest.has(a)) absent.push(a); }
    function avg(keys, bloom) {
      if (!keys.length) return 0;
      var s = 0; keys.forEach(function (k) { s += sim.get(k, bloom).disk; }); return s / keys.length;
    }
    var span = Math.max(2, Math.round(maxId / 40)), rs = 0, rn = 0;
    for (var r = 0; r + span < maxId; r += Math.round(maxId / 20)) { rs += sim.rangeTables(r, r + span); rn++; }
    return { present: avg(present, false), presentBloom: avg(present, true), absent: avg(absent, false), absentBloom: avg(absent, true),
      range: rn ? rs / rn : 0, span: span / 2, nPresent: present.length, nAbsent: absent.length };
  }

  // Workload generators. Keys are even integers 0 .. 2*(keyspace-1).
  // kind: "random" | "seq" | "hot" (90% of writes to a fixed 20% of keys) | "delete"
  function genOps(kind, n, keyspace, rand, st) {
    var out = [];
    for (var i = 0; i < n; i++) {
      if (kind === "seq") { out.push({ op: "put", key: 2 * (st.cursor % keyspace) }); st.cursor++; }
      else if (kind === "hot") {
        var hot = Math.max(1, Math.floor(keyspace / 5));
        var id = rand() < 0.9 ? Math.floor(rand() * hot) * 5 : Math.floor(rand() * keyspace);
        out.push({ op: "put", key: 2 * Math.min(keyspace - 1, id) });
      } else if (kind === "delete") out.push({ op: "del", key: 2 * Math.floor(rand() * keyspace) });
      else out.push({ op: "put", key: 2 * Math.floor(rand() * keyspace) });
    }
    return out;
  }
  function applyOp(sim, o) { if (o.op === "del") sim.del(o.key); else sim.put(o.key, o.val); }
  function keyName(k) { var s = String(k); while (s.length < 4) s = "0" + s; return "k" + s; }
  /* CORE-END */

  if (typeof window === "undefined" || !window.SDLab) return;
  var S = window.SDLab;
  var KEYSPACE = 2000, MAX_OPS = 40000;

  S.onReady("lab-lsm-tree", function (root) {
    var ID = "#lab-lsm-tree";
    S.injectStyle("sd-style-lsm-tree", [
      ID + "{--lsm-sst:var(--md-primary-fg-color);--lsm-tomb:#c62828;--lsm-hit:#2e7d32;--lsm-probe:var(--md-accent-fg-color);}",
      "[data-md-color-scheme='slate'] " + ID + "{--lsm-sst:#7986cb;--lsm-tomb:#ef9a9a;--lsm-hit:#81c784;}",
      ID + " fieldset{border:1px solid var(--md-default-fg-color--lightest);border-radius:8px;margin:0 0 .6rem;padding:.4rem .7rem;}",
      ID + " legend{font-weight:600;padding:0 .3rem;}",
      ID + " svg text{font-family:var(--md-code-font-family);}",
      ID + " .lsm-sst{fill:var(--lsm-sst);fill-opacity:.45;stroke:var(--lsm-sst);stroke-width:1;}",
      ID + " .lsm-tomb{fill:var(--lsm-tomb);}",
      ID + " .lsm-probe{fill:none;stroke:var(--lsm-probe);stroke-width:2.5;}",
      ID + " .lsm-skip{fill:none;stroke:var(--md-default-fg-color);stroke-opacity:.6;stroke-width:1.5;stroke-dasharray:3 2;}",
      ID + " .lsm-hit{fill:none;stroke:var(--lsm-hit);stroke-width:3.5;}",
      ID + " .lsm-key{stroke:var(--lsm-probe);stroke-width:1;stroke-dasharray:4 3;}",
      ID + " .lsm-lbl{fill:var(--md-default-fg-color);font-size:11px;font-weight:700;}",
      ID + " .lsm-sub{fill:var(--md-default-fg-color);fill-opacity:.65;font-size:9.5px;}",
      ID + " .lsm-row{fill:var(--md-default-fg-color);fill-opacity:.04;}",
      ID + " .lsm-mem{fill:var(--md-accent-fg-color);fill-opacity:.6;}",
      ID + " .lsm-memb{fill:none;stroke:var(--md-default-fg-color);stroke-opacity:.4;}",
      ID + " .lsm-note{opacity:.8;font-size:.65rem;}",
      ID + " .lsm-result{border-left:4px solid var(--md-accent-fg-color);padding:.35rem .7rem;margin:.5rem 0;background:var(--md-default-bg-color);border-radius:4px;min-height:1.4em;}",
      ID + " .lsm-result p{margin:.2rem 0;}",
      ID + " .lsm-cur{font-weight:700;background:var(--md-default-fg-color--lightest);}",
      ID + " .lsm-check{display:inline-flex;gap:.35rem;align-items:center;}",
      ID + " .lsm-scroll{overflow-x:auto;} " + ID + " .lsm-scroll svg{min-width:560px;}"
    ].join("\n"));

    var seed = 7, history = [], queue = [], seqCursor = { cursor: 0 }, rand = S.rng(seed), probeRand = S.rng(seed + 2), sims = {}, lastLookup = null, rafId = null;

    var stratSel = S.el("select", { "aria-label": "Compaction strategy", onchange: function () { lastLookup = null; render(); } }, [
      S.el("option", { value: "leveled", text: "Leveled (LevelDB / RocksDB default)" }),
      S.el("option", { value: "tiered", text: "Size-tiered (Cassandra STCS)" })
    ]);
    var fanout = S.slider("Level fanout", { min: 4, max: 10, step: 1, value: 10, format: function (v) { return v + "×"; } }, function () { rebuild(); });
    var bloomCb = S.el("input", { type: "checkbox", checked: true, onchange: function () { if (lastLookup) doLookup(lastLookup.key); else render(); } });
    var animCb = S.el("input", { type: "checkbox", checked: true });
    root.appendChild(S.el("fieldset", {}, [S.el("legend", { text: "Engine" }), S.el("div", { class: "sd-controls" }, [
      S.el("label", { class: "lsm-check" }, ["Compaction ", stratSel]), fanout.wrap,
      S.el("label", { class: "lsm-check" }, [bloomCb, "Bloom filter per SSTable (10 bits/key) for lookups"]),
      S.el("label", { class: "lsm-check" }, [animCb, "Animate workloads"])
    ])]));

    var status = S.el("span", { class: "lsm-note", "aria-live": "polite" });
    root.appendChild(S.el("fieldset", {}, [S.el("legend", { text: "Workload (applied to both engines, so you can compare)" }), S.el("div", { class: "sd-controls" }, [
      S.button("+1,000 random puts", function () { enqueue(genOps("random", 1000, KEYSPACE, rand, seqCursor)); }),
      S.button("+1,000 sequential puts", function () { enqueue(genOps("seq", 1000, KEYSPACE, rand, seqCursor)); }),
      S.button("+1,000 updates (hot 20%)", function () { enqueue(genOps("hot", 1000, KEYSPACE, rand, seqCursor)); }),
      S.button("Delete 500 random keys", function () { enqueue(genOps("delete", 500, KEYSPACE, rand, seqCursor)); }),
      S.button("Full compaction", function () { finishQueue(); sims.leveled.fullCompaction(); sims.tiered.fullCompaction(); history.push({ op: "full" }); lastLookup = null; render(); }, "sd-secondary"),
      S.button("Reset to default workload", function () { resetTo(defaultOps()); }, "sd-secondary"),
      S.button("Empty tree", function () { resetTo([]); }, "sd-secondary"),
      status
    ])]));

    var keyIn = S.el("input", { type: "number", min: 0, max: KEYSPACE * 2 - 1, value: 1000, "aria-label": "Key id", style: "width:6em" });
    root.appendChild(S.el("fieldset", {}, [S.el("legend", { text: "Single key (workloads write even ids 0–3998; odd ids are never written by them)" }), S.el("div", { class: "sd-controls" }, [
      S.el("label", { class: "lsm-check" }, ["Key id", keyIn]),
      S.button("Put", function () { var k = readKey(); if (k !== null) { enqueue([{ op: "put", key: k }]); finishQueue(); doLookup(k); } }),
      S.button("Delete", function () { var k = readKey(); if (k !== null) { enqueue([{ op: "del", key: k }]); finishQueue(); doLookup(k); } }),
      S.button("Lookup", function () { var k = readKey(); if (k !== null) { finishQueue(); doLookup(k); } }),
      S.button("Lookup an absent key", function () { var k = 2 * Math.floor(probeRand() * KEYSPACE) + 1; keyIn.value = k; finishQueue(); doLookup(k); }, "sd-secondary")
    ])]));

    var result = S.el("div", { class: "lsm-result", "aria-live": "polite" });
    var stats = S.el("div", { class: "sd-grid" });
    var svgWrap = S.el("div", { class: "lsm-scroll" });
    var chart = S.svg("svg", { class: "sd-canvas", role: "img", "aria-label": "Memtable and SSTables by level, positioned by key range" });
    svgWrap.appendChild(chart);
    var legend = S.el("p", { class: "lsm-note", text: "Each box is an SSTable spanning its key range (left = k0000, right = k3999). Red strip = share of tombstones. After a lookup: solid accent outline = SSTable read from disk, dashed = skipped by its Bloom filter, green = where the key was found." });
    var cmp = S.el("table", { class: "sd-table" });
    var logBox = S.el("div", { class: "sd-log", "aria-label": "Flush and compaction log" });
    root.appendChild(result);
    root.appendChild(stats);
    root.appendChild(svgWrap);
    root.appendChild(legend);
    root.appendChild(S.el("h4", { text: "Same history, both strategies" }));
    root.appendChild(cmp);
    root.appendChild(S.el("details", {}, [S.el("summary", { text: "Flush and compaction log (current strategy)" }), logBox]));

    function readKey() {
      var k = Math.floor(+keyIn.value);
      if (!isFinite(k) || k < 0 || k >= KEYSPACE * 2) { setResult([["Key id must be between 0 and " + (KEYSPACE * 2 - 1) + ".", "sd-warn"]]); return null; }
      return k;
    }
    function makeSim(strategy) { return new LSM({ strategy: strategy, fanout: fanout.value(), hash: S.hash32 }); }
    function defaultOps() {
      var r = S.rng(seed), st = { cursor: 0 };
      return genOps("random", 4000, KEYSPACE, r, st).concat(genOps("hot", 4000, KEYSPACE, r, st));
    }
    function replay(ops) {
      sims = { leveled: makeSim("leveled"), tiered: makeSim("tiered") };
      ops.forEach(function (o) {
        if (o.op === "full") { sims.leveled.fullCompaction(); sims.tiered.fullCompaction(); }
        else { applyOp(sims.leveled, o); applyOp(sims.tiered, o); }
      });
    }
    function resetTo(ops) {
      queue = []; rand = S.rng(seed + 1); probeRand = S.rng(seed + 2); seqCursor = { cursor: 0 };
      history = ops.slice(); lastLookup = null;
      replay(history);
      setResult([["Write keys with the workload buttons, then look up a key to see its probe path.", ""]]);
      render();
    }
    function rebuild() { finishQueue(); lastLookup = null; replay(history); render(); }
    function enqueue(ops) {
      if (history.length + queue.length + ops.length > MAX_OPS) { status.textContent = "History is full (" + MAX_OPS + " operations). Reset to continue."; return; }
      queue = queue.concat(ops);
      if (!animCb.checked) { finishQueue(); render(); return; }
      if (rafId === null) rafId = (window.requestAnimationFrame || function (cb) { return setTimeout(cb, 16); })(frame);
    }
    function applyQueued(n) {
      var batch = queue.splice(0, n);
      batch.forEach(function (o) { history.push(o); applyOp(sims.leveled, o); applyOp(sims.tiered, o); });
    }
    function finishQueue() { if (queue.length) applyQueued(queue.length); }
    function frame() {
      rafId = null;
      if (!document.body.contains(root)) { queue = []; return; }   // page navigated away: stop
      if (!queue.length) return;
      applyQueued(40);
      lastLookup = null;
      render();
      status.textContent = queue.length ? queue.length + " operations queued…" : "";
      if (queue.length) rafId = (window.requestAnimationFrame || function (cb) { return setTimeout(cb, 16); })(frame);
    }

    function cur() { return sims[stratSel.value]; }
    function doLookup(k) {
      var sim = cur(), r = sim.get(k, bloomCb.checked);
      lastLookup = { key: k, res: r };
      var lines = [], val = r.entry ? (r.entry.del ? "deleted (tombstone, seq " + r.entry.seq + ")" : "\"" + r.entry.val + "\" (seq " + r.entry.seq + ")") : "not found";
      lines.push(["Lookup " + keyName(k) + " → " + val + (r.from === "memtable" ? ", served from the memtable (no disk read)." : "."), r.entry ? (r.entry.del ? "sd-warn" : "sd-ok") : ""]);
      if (r.from !== "memtable") {
        var path = r.probes.map(function (p) {
          return "SST #" + p.t.id + (sim.o.strategy === "tiered" ? "" : " (L" + p.t.level + ")") + (p.skipped ? " skipped by Bloom" : (p.hit ? " HIT" : " read, miss"));
        });
        lines.push(["Probe path: " + (path.length ? path.join(" → ") : "no SSTable covers this key") + ".", ""]);
        var fp = r.probes.filter(function (p) { return !p.skipped && !p.hit; }).length;
        lines.push([r.disk + " SSTable read(s) from disk" + (bloomCb.checked ? ", " + r.probes.filter(function (p) { return p.skipped; }).length + " avoided by Bloom filters" + (fp ? ", " + fp + " Bloom false positive(s)" : "") : " (Bloom filters off)") + ".", "lsm-note"]);
      }
      setResult(lines);
      render();
    }
    function setResult(lines) {
      while (result.firstChild) result.removeChild(result.firstChild);
      lines.forEach(function (l) { result.appendChild(S.el("p", { class: l[1], text: l[0] })); });
    }
    function stat(label, value, sub) {
      return S.el("div", { class: "sd-stat" }, [S.el("div", { class: "sd-stat-label", text: label }), S.el("div", { class: "sd-stat-value", text: value }),
        sub ? S.el("div", { class: "lsm-note", text: sub }) : null]);
    }
    function f2(x) { return isFinite(x) ? x.toFixed(2) : "–"; }

    function render() {
      var sim = cur(), st = sim.stats(), ra = readAmp(sim, KEYSPACE, 200);
      fanout.wrap.style.opacity = stratSel.value === "leveled" ? "1" : "0.5";
      while (stats.firstChild) stats.removeChild(stats.firstChild);
      stats.appendChild(stat("Operations", String(history.length), S.fmtBytes(st.user) + " written by the user"));
      stats.appendChild(stat("Write amplification", st.user ? f2(st.wa) + "×" : "–",
        "WAL " + f2(st.wal / (st.user || 1)) + " + flush " + f2(st.flush / (st.user || 1)) + " + compaction " + f2(st.compact / (st.user || 1))));
      stats.appendChild(stat("Read amp: present key", f2(bloomCb.checked ? ra.presentBloom : ra.present), "SSTables read per lookup " + (bloomCb.checked ? "(with Bloom; " + f2(ra.present) + " without)" : "(no Bloom; " + f2(ra.presentBloom) + " with)")));
      stats.appendChild(stat("Read amp: absent key", f2(bloomCb.checked ? ra.absentBloom : ra.absent), bloomCb.checked ? "with Bloom; " + f2(ra.absent) + " without" : "no Bloom; " + f2(ra.absentBloom) + " with"));
      stats.appendChild(stat("Range scan", f2(ra.range), "SSTables opened per " + ra.span + "-key scan (Bloom cannot help)"));
      stats.appendChild(stat("Space amplification", st.live ? f2(st.sa) + "×" : "–", S.fmtBytes(st.disk) + " on disk / " + S.fmtBytes(st.live) + " live"));
      stats.appendChild(stat("Tombstones on disk", String(st.tombs), sim.tombsDropped + " purged so far"));
      stats.appendChild(stat("SSTables", String(st.tables), sim.compactions + " compactions, " + sim.flushes + " flushes"));
      drawTree(sim);
      drawCompare(ra);
      while (logBox.firstChild) logBox.removeChild(logBox.firstChild);
      sim.log.slice().reverse().forEach(function (l) { logBox.appendChild(S.el("div", { text: l })); });
      if (!sim.log.length) logBox.appendChild(S.el("div", { text: "No flushes yet." }));
    }

    function drawCompare(raCur) {
      while (cmp.firstChild) cmp.removeChild(cmp.firstChild);
      var cols = ["leveled", "tiered"], data = {};
      cols.forEach(function (c) { data[c] = { st: sims[c].stats(), ra: c === stratSel.value ? raCur : readAmp(sims[c], KEYSPACE, 200) }; });
      cmp.appendChild(S.el("thead", {}, S.el("tr", {}, ["Metric", "Leveled (fanout " + fanout.value() + ")", "Size-tiered"].map(function (h, i) {
        return S.el("th", { class: i && cols[i - 1] === stratSel.value ? "lsm-cur" : null, text: h });
      }))));
      var rows = [
        ["Write amplification (incl. WAL)", function (d) { return d.st.user ? f2(d.st.wa) + "×" : "–"; }],
        ["Lookup, present key: SSTables read (no Bloom / Bloom)", function (d) { return f2(d.ra.present) + " / " + f2(d.ra.presentBloom); }],
        ["Lookup, absent key: SSTables read (no Bloom / Bloom)", function (d) { return f2(d.ra.absent) + " / " + f2(d.ra.absentBloom); }],
        ["Range scan: SSTables opened", function (d) { return f2(d.ra.range); }],
        ["Space amplification", function (d) { return d.st.live ? f2(d.st.sa) + "×" : "–"; }],
        ["Tombstones on disk", function (d) { return String(d.st.tombs); }],
        ["SSTables", function (d) { return String(d.st.tables); }]
      ];
      var tb = S.el("tbody");
      rows.forEach(function (r) {
        tb.appendChild(S.el("tr", {}, [S.el("td", { text: r[0] })].concat(cols.map(function (c) { return S.el("td", { class: c === stratSel.value ? "lsm-cur" : null, text: r[1](data[c]) }); }))));
      });
      cmp.appendChild(tb);
    }

    function packLanes(tables) {
      var lanes = [];
      tables.slice().sort(byMin).forEach(function (t) {
        for (var i = 0; i < lanes.length; i++) if (lanes[i] < t.min) { lanes[i] = t.max; t._lane = i; return; }
        lanes.push(t.max); t._lane = lanes.length - 1;
      });
      return Math.max(1, lanes.length);
    }

    function drawTree(sim) {
      while (chart.firstChild) chart.removeChild(chart.firstChild);
      var W = 760, LEFT = 118, RIGHT = 8, LANE = 16, GAP = 10, maxKey = KEYSPACE * 2;
      var x = function (k) { return LEFT + k / maxKey * (W - LEFT - RIGHT); };
      var rows = [];
      if (sim.o.strategy === "tiered") {
        var byTier = {};
        sim.tables.forEach(function (t) { var k = sim.tierOf(t); (byTier[k] = byTier[k] || []).push(t); });
        var maxTier = Math.max(2, Object.keys(byTier).reduce(function (m, k) { return Math.max(m, +k); }, 0));
        for (var tr = 0; tr <= maxTier; tr++) {
          var tl = byTier[tr] || [];
          rows.push({ label: "Tier " + tr, sub: "~" + Math.pow(sim.o.tierMin, tr) + "× memtable, " + tl.length + " SST", tables: tl });
        }
      } else {
        var deepest = 3;
        for (var i = 1; i < MAX_LEVELS; i++) if (sim.levels[i].length) deepest = Math.max(deepest, i);
        for (var lv = 0; lv <= deepest; lv++) {
          var bytes = sim.levelBytes(lv);
          rows.push({ label: "L" + lv, sub: lv === 0 ? sim.levels[0].length + "/" + sim.o.l0Trigger + " SSTs" : S.fmtBytes(bytes) + " / " + S.fmtBytes(sim.levelTarget(lv)), tables: sim.levels[lv] });
        }
      }
      var y = 8, frag = document.createDocumentFragment();
      // memtable row
      frag.appendChild(S.svg("text", { x: 4, y: y + 12, class: "lsm-lbl", text: "Memtable" }));
      frag.appendChild(S.svg("text", { x: 4, y: y + 24, class: "lsm-sub", text: sim.mem.size + "/" + sim.o.memEntries + " + WAL" }));
      frag.appendChild(S.svg("rect", { x: LEFT, y: y + 4, width: (W - LEFT - RIGHT), height: 14, rx: 3, class: "lsm-memb" }));
      frag.appendChild(S.svg("rect", { x: LEFT, y: y + 4, width: (W - LEFT - RIGHT) * sim.mem.size / sim.o.memEntries, height: 14, rx: 3, class: "lsm-mem" }));
      y += 32;
      var probeOf = {};
      if (lastLookup && lastLookup.res.from !== "memtable") lastLookup.res.probes.forEach(function (p) { probeOf[p.t.id] = p; });
      rows.forEach(function (row) {
        var lanes = packLanes(row.tables), h = lanes * LANE + 6;
        frag.appendChild(S.svg("rect", { x: LEFT - 2, y: y - 2, width: W - LEFT - RIGHT + 4, height: h, class: "lsm-row" }));
        frag.appendChild(S.svg("text", { x: 4, y: y + 11, class: "lsm-lbl", text: row.label }));
        frag.appendChild(S.svg("text", { x: 4, y: y + 23, class: "lsm-sub", text: row.sub }));
        row.tables.forEach(function (t) {
          var bx = x(t.min), bw = Math.max(3, x(t.max) - x(t.min)), by = y + t._lane * LANE, bh = LANE - 3;
          var g = S.svg("g", {});
          g.appendChild(S.svg("title", { text: "SST #" + t.id + ": " + keyName(t.min) + "–" + keyName(t.max) + ", " + t.entries.length + " entries, " + t.tombs + " tombstones, " + S.fmtBytes(t.bytes) }));
          g.appendChild(S.svg("rect", { x: bx, y: by, width: bw, height: bh, rx: 2, class: "lsm-sst" }));
          if (t.tombs) g.appendChild(S.svg("rect", { x: bx, y: by + bh - 4, width: Math.max(1.5, bw * t.tombs / t.entries.length), height: 4, class: "lsm-tomb" }));
          var p = probeOf[t.id];
          if (p) g.appendChild(S.svg("rect", { x: bx - 1, y: by - 1, width: bw + 2, height: bh + 2, rx: 2, class: p.skipped ? "lsm-skip" : (p.hit ? "lsm-hit" : "lsm-probe") }));
          frag.appendChild(g);
        });
        y += h + GAP;
      });
      if (lastLookup) frag.appendChild(S.svg("line", { x1: x(lastLookup.key), x2: x(lastLookup.key), y1: 4, y2: y - GAP, class: "lsm-key" }));
      [0, 1000, 2000, 3000, 3999].forEach(function (k) { frag.appendChild(S.svg("text", { x: x(k), y: y + 6, "text-anchor": k ? (k === 3999 ? "end" : "middle") : "start", class: "lsm-sub", text: keyName(k) })); });
      chart.setAttribute("viewBox", "0 0 " + W + " " + (y + 12));
      chart.appendChild(frag);
    }

    resetTo(defaultOps());
  });
})();
