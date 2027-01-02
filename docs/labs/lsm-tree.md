# LSM-Tree & Compaction

!!! abstract "In one minute"
    A log-structured merge tree turns random writes into sequential ones: every write goes to an append-only
    **write-ahead log** and an in-memory **memtable**, which is flushed as an immutable, sorted **SSTable** when
    it fills. Reads must then look in several files, so a background **compaction** process keeps merging
    SSTables. How you compact decides where you pay: **leveled** compaction rewrites data more often (higher
    **write amplification**) to keep each level non-overlapping (lower **read** and **space amplification**);
    **size-tiered** compaction rewrites less but leaves many overlapping files and stale versions behind.
    This lab runs the same write history through both engines side by side and measures all three
    amplifications, Bloom filters and tombstones included.

## How it works

**Write path.** A put or delete is appended to the WAL (for durability) and inserted into the memtable. A delete
writes a **tombstone**, a marker that says "this key is gone"; the old value is not touched. When the memtable
holds 50 distinct keys, it is written out as a sorted SSTable and its WAL segment is discarded.

**Leveled compaction** (LevelDB, RocksDB's default). Flushed SSTables land in L0, where they may overlap. When L0
has 4 files, they are merged with the overlapping part of L1. Every level from L1 down is a single sorted run of
non-overlapping SSTables, and each level may hold *fanout* times more bytes than the one above (L1 = 20 KB here).
When a level is over its target, one SSTable is merged into the overlapping SSTables of the next level. If
nothing overlaps, the file is simply moved down without being rewritten (a *trivial move*).

**Size-tiered compaction** (Cassandra's default, STCS). SSTables are grouped by size. When 4 SSTables of similar size
exist, they are merged into one bigger SSTable. Nothing keeps files from overlapping, so a key can live in many
files at once.

**Tombstones** can only be dropped when a compaction proves that no older version of the key survives in a file
outside the merge. Otherwise the deleted value would reappear.

**Amplification**, as the lab measures it:

$$
\text{write amp} = \frac{\text{WAL} + \text{flush} + \text{compaction bytes written}}{\text{bytes written by the user}}
\qquad
\text{space amp} = \frac{\text{bytes in SSTables}}{\text{bytes of live data}}
$$

**Read amp** is the number of SSTables a point lookup actually reads. It is averaged over 200 present keys and 200
absent keys. A lookup checks the memtable, then L0 newest-first, then one SSTable per level. Size-tiered checks
every SSTable whose key range covers the key, newest first. A per-SSTable **Bloom filter** (10 bits per key, about
1% false positives) lets a lookup skip files that cannot hold the key. Range scans cannot use Bloom filters, so
the lab also counts the SSTables a 50-key scan must open.

## How to use

The workload buttons apply the same operations to *both* engines. The diagram shows the strategy you select,
and the table under it compares both. Workloads write even key ids from `k0000` to `k3998`, so odd ids are
never present: use them, or *Lookup an absent key*, to test misses. Every SSTable is a box placed by its key
range; a red strip marks the share of tombstones inside it. After a lookup, the probe path is outlined: solid
for files read from disk, dashed for files a Bloom filter skipped, green where the key was found. Hover a box
for its details. *Reset to default workload* reloads 4,000 random puts plus 4,000 updates to a hot 20% of
keys (seed 7).

## The lab

<div class="sd-lab" id="lab-lsm-tree"></div>

## Experiments

1. **The amplification triangle.** Load the page (or press *Reset to default workload*) and read the comparison
   table. Leveled writes about 6.3× the user's bytes; size-tiered writes about 3.8×. In return, leveled keeps
   space amplification at about 1.16× against size-tiered's 1.91×. Without Bloom filters, a present-key lookup
   reads about 3.4 SSTables under leveled and 5.5 under size-tiered. Neither strategy wins all three numbers;
   this is the RUM trade-off (read, update, memory) in miniature.
2. **Watch compaction happen.** Keep *Animate workloads* on, select *Leveled* and press *+1,000 random puts*.
   The memtable bar fills and flushes into L0. At 4 files, L0 merges into L1, which then overflows into L2. Open
   the log: each `L1→L2` line merges 1 SSTable from L1 with 2–7 SSTables from L2 and rewrites all of them. That
   one-into-many merge is where leveled pays its write amplification. Switch to *Size-tiered* and read its log
   for the same batch: about 6 merges of 4 similar-sized SSTables each, against 18 `L1→L2` merges under leveled.
3. **Bloom filters make misses almost free.** In the default state, an absent key costs about 3.6 SSTable reads
   under leveled and 7 under size-tiered without Bloom filters, but 0.01–0.03 with them. Press *Lookup an
   absent key* with the checkbox on and off and compare the probe paths: with filters, every box on the path is
   dashed. For present keys, filters bring both strategies down to about 1.0 read. Filters do nothing for range
   scans, which still open about 4.7 (leveled) and 7 (size-tiered) SSTables, so leveled keeps its read
   advantage for scans.
4. **Deletes cost space before they free it.** From the default state, press *Delete 500 random keys* twice.
   Live data shrinks, yet space amplification *rises* to about 1.7× (leveled) and 3.1× (size-tiered), because
   about 600 and 770 tombstones now sit on disk next to the values they shadow. Press *+1,000 random puts*: under
   leveled, compactions carry the tombstones down to L2, meet the old values and purge them all (0 left);
   size-tiered still holds about 550, because its merges rarely include every file that holds an old version.
   Press *Full compaction*: both drop to 0 tombstones and exactly 1.00× space amplification.
5. **Sequential keys are the best case for leveled.** Press *Empty tree*, then *+1,000 sequential puts* twice.
   Leveled write amplification is exactly 2.00× (WAL plus flush); the log shows *trivial move* lines, because a
   new file never overlaps older data and is re-linked downward instead of being rewritten. Size-tiered still
   merges blindly and ends at 3.80×. This is why time-ordered keys (logs, time series) are cheap to ingest into
   LSM stores.
6. **Fanout moves the cost around.** From the default state, set *Level fanout* to 4. An L3 appears. Write
   amplification drops from 6.3× to about 5.6×, but space amplification rises to about 1.5× and a lookup without
   Bloom filters reads about 3.9 SSTables instead of 3.4. A small fanout means smaller merges per level but more
   levels, and more data sitting in upper levels as stale copies.

## What this teaches

- **Pick the strategy from the workload.** Write-heavy workloads with few reads (metrics, logs, event ingestion)
  favor size-tiered or time-windowed compaction. Read-heavy or space-constrained workloads favor leveled. Many
  engines offer hybrids (RocksDB's universal compaction, tiered upper levels with a leveled last level).
  Cassandra 5.0 added the Unified Compaction Strategy, which covers the range between tiered and leveled with
  a scaling parameter and is
  [recommended for new workloads](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/overview.html),
  although STCS is still the default.
- **Write amplification is a hardware budget.** At 10× write amplification, 50 MB/s of user writes is 500 MB/s
  of device writes, and SSD endurance is rated in total bytes written. Measure it (RocksDB reports it per level)
  before you scale ingest.
- **Size-tiered needs free space headroom.** Merging the largest tier rewrites most of the data set at once, so
  the old and new files coexist until the merge finishes. Plan disk at well under 50% full for STCS.
- **Bloom filters are why LSM reads are acceptable.** Roughly 10 bits per key turns most file probes into a
  memory check. The cost is RAM proportional to key count, and no help at all for range scans.
- **Tombstones are a real operational hazard.** Delete-heavy tables (queues, TTL'd data) accumulate tombstones
  that slow reads and hold space until a compaction reaches the old values. Cassandra's `gc_grace_seconds`
  exists for the same reason: drop a tombstone too early and a replica that missed the delete resurrects the
  value.

Related pages:

- [NoSQL databases](../building-blocks/databases-nosql.md): where LSM storage engines show up and why.
- [Relational databases and storage engines](../building-blocks/databases-relational.md): B-trees vs LSM trees.
- [Bigtable](../papers/bigtable.md) and [Cassandra](../papers/cassandra.md): SSTables, memtables and compaction in production systems.
- [Bloom filter lab](bloom-filter.md): the per-SSTable filter that cuts absent-key probes.
- [Design a key-value store](../case-studies/key-value-store.md): choosing a storage engine for a full design.
- RocksDB's [compaction documentation](https://github.com/facebook/rocksdb/wiki/Compaction) for the production details.

## Check yourself

??? question "Why does leveled compaction have higher write amplification than size-tiered?"
    Each time an SSTable moves from level *i* to *i+1*, it is merged with the overlapping files in the next level,
    roughly *fanout* files' worth of data, and all of it is rewritten. A byte is rewritten about *fanout* times per
    level it passes through. Size-tiered merges files of similar size, so each byte is rewritten roughly once per
    tier, about log₄ of the data size relative to the memtable.

??? question "Bloom filters cut absent-key reads to almost zero. Why do engines still prefer leveled compaction for read-heavy workloads?"
    Filters only help point lookups. Range scans must merge every SSTable whose key range overlaps the scan, and
    size-tiered has many overlapping files. Leveled also has lower space amplification, so more of the working set
    fits in the page cache, and fewer stale versions to skip. And a Bloom false positive still costs a read, more
    often when there are more files.

??? question "A table that is mostly deletes keeps growing on disk. What is going on, and what can you do?"
    Each delete writes a tombstone, and the tombstone can only be purged when a compaction merges it with every
    older version of the key. Until then, both the tombstone and the old value occupy space, and reads must skip
    tombstones. Options: a compaction strategy that reaches the bottom level sooner (leveled, or a TTL-aware or
    time-window strategy when whole files expire together); a manual or scheduled major compaction; or modeling the
    data so you can drop whole partitions or tables instead of deleting rows.

??? question "Why is write amplification at least 2 in this lab even when no compaction happens?"
    Every byte is written once to the WAL for durability and once more when the memtable is flushed to an SSTable.
    Some engines skip the WAL for bulk loads, or write large values to a separate value log (WiscKey-style key-value
    separation) so that compactions move only keys and pointers.

??? question "Size-tiered lookups in the lab read files newest-first but cannot always stop at the first hit. Why not?"
    A merged SSTable mixes old and new entries, so the file with the newest *maximum* sequence number can hold an
    older version of a particular key than another file does. The reader keeps going until the newest version it
    has found is newer than everything the remaining files could contain. Leveled compaction guarantees that newer
    data is always in a higher level, so it can stop at the first hit.
