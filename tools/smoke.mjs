#!/usr/bin/env node
// tools/smoke.mjs — headless end-to-end harness.
//
// Runs `runPipeline` from worker.js against the cached reference feed with the map
// files pointed at an unresolvable host (`DEAD_WORLD_URL`), and asserts the golden
// golden numbers fixed by prior runs of this harness. The OSM layer has no off switch, so the
// dead bucket is what keeps the run offline and deterministic (§(f)1's failure path
// yields an empty `GeoData`). The numbers are measured, not guessed: a change means
// an algorithm changed. Never adjust an assertion to make it pass.
//
//   node tools/smoke.mjs [--feed <path>] [--quiet] [--json]
//                        [--no-merge] [--merge-pipeline] [--no-expansion]
//
// B1 (border) re-runs the feed with `borderBbox` clipping ~20 % of served stops off
// the south edge and asserts CONTRACT.md §(b) "Stop set" as shape checks and
// relations, never goldens: a clipped run is not a stable reference.
//
// X1 and X2 (Expansion Pack Vol. 1) re-run the feed twice more, with `expansionVol1`
// explicitly false (X1) and then true (X2), under their own `EXPANSION:` line. OFF is
// an identity with the plain run: the report minus `opts`, the degradations, errors
// and logs, and the `renderCurses`, `renderYourGame` and `renderStrategy` markup; and
// no trace of the pack anywhere in it. ON is shapes and relations to OFF, never
// goldens: 74 curse rows, the base 24 untouched, fitness, zone scores and findings
// unchanged, every OFF house rule still present, the argv flag echoed only when on. On
// the dead world the eight Vol. 1 count rows degrade `osm_unavailable`, while the four
// distance gates and Hide-And-Seek-Ception's clearance row still decide, from the feed
// and the border. It is the one harness that runs worker.js's expansion block: OFF logs
// nothing under `rules (expansion)`, ON logs the station clearance exactly once.
// `--no-expansion` skips both. None of it joins SUMMARY.
//
// The MERGE phases cover `gtfs/merge.js` and report their own pass/fail line:
//
//   M1  self-merge — identical bytes, identical hashes, 100 % id collision.
//   M2  two feeds — reference plus Rochester, when cached. Additivity, window
//       intersection, mixed-timezone warning, referential integrity.
//   M3  end to end (`--merge-pipeline`) — a merged run reaching `done`; shape only.
//   M4  failure path (`--merge-pipeline`) — one of three sources dead. The run must
//       survive and §09 must credit exactly the two feeds that loaded.
//   M5  big pair (`--merge-pipeline`) — reference plus MBTA, whose trip-count primary
//       ships no `fare_attributes.txt`; covers the fare fallback.
//
// `--merge-pipeline` opts into the slow phases (M5 alone reads an 18 MB feed). M1 and
// M2 run by default. A fixture missing from `cache/` prints SKIP, not FAIL.
// `--no-merge` skips the phases entirely.
//
// Node has no `Worker`, `indexedDB` or `File`: `runPipeline` takes its message sink
// as an argument, `lib/cache.js` falls back to a Map, and the zip is handed in as a
// `Blob` with the same duck type (`.arrayBuffer()`, `.name`) as a picked `File`.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import process from 'node:process';

import { runPipeline } from '../worker.js';
import { SQM_PER_SQMI, cmpStr } from '../lib/core.js';
import { openCache } from '../lib/cache.js';
import { loadFeed, stopTimesOf } from '../gtfs/feed.js';
import { mergeFeeds, mergeOrder, feedSourceRows, MERGE_TABLES } from '../gtfs/merge.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

// The Rapid, summer 2026 — 2.7 MB. Every golden number was measured on it.
const REFERENCE_FEED = path.join(REPO, 'cache', 'gtfs', 'c25d617e4716161f.zip');

const argv = process.argv.slice(2);
const QUIET = argv.includes('--quiet');
const JSON_OUT = argv.includes('--json');
const feedArg = argv.indexOf('--feed');
const FEED_PATH = feedArg >= 0 && argv[feedArg + 1] ? argv[feedArg + 1] : REFERENCE_FEED;
const NO_MERGE = argv.includes('--no-merge');
const MERGE_PIPELINE = argv.includes('--merge-pipeline');
const NO_EXPANSION = argv.includes('--no-expansion');

// Rochester, summer 2026 — 508 KB, a different timezone, no ids in common. Optional.
const SECOND_FEED = path.join(REPO, 'cache', 'gtfs', '7da582fb8508a2f9.zip');

// MBTA, summer 2026 — 18 MB, 83,098 trips, no `fare_attributes.txt`. The only cached
// feed that out-trips the reference while shipping no fares (M5). Optional, slow.
const BIG_FEED = path.join(REPO, 'cache', 'gtfs', '3e729bcf6f763c38.zip');

// `.invalid` is reserved by RFC 2606: M4's dead source fails in DNS, never hangs.
const DEAD_FEED_URL = 'https://feed.invalid/dead.zip';

// An unresolvable world-file host. The pipeline takes CONTRACT.md §(f)1's failure
// path (`nonFatal('geo')`, `emptyGeoData`, `geo.available === false`), which is the
// GeoData the goldens were measured on, with the E and A axes dropped from the
// denominator. Fails in DNS, so online and offline machines produce the same report.
const DEAD_WORLD_URL = 'https://world.invalid/world';

// Shared by every `runPipeline` call here; only `source` differs.
const PIPELINE_OPTS = {
  worldBaseUrl: DEAD_WORLD_URL,
  asOf: null,
  sizeOverride: null,
  zoneRadiusM: null,
  hidingPeriodMin: null,
  startStopId: null,
  borderShape: 'bbox',
  borderBbox: null,
  excludeStops: [],
  excludeRoutes: [],
  departure: '09:00:00',
  boardSlackS: 0,
  offline: false,
  refresh: false,
};

// The B1 border: a south edge at the 20th latitude percentile of served stops keeps
// ~1,190 of 1,490, staying MEDIUM and clear of `IN_PLAY_MIN_SHARE` — "the reader
// trimmed the map", not "missed the city". W/N/E are the feed's own box.
const BORDER_CLIP_BBOX = Object.freeze([42.8989, -85.88913, 43.043655, -85.530098]);

// ── console helpers ──────────────────────────────────────────────────────────

const GREEN = '[32m';
const RED = '[31m';
const DIM = '[2m';
const RESET = '[0m';
const colour = process.stdout.isTTY ? (c, s) => `${c}${s}${RESET}` : (_c, s) => s;

function line(text) { if (!JSON_OUT) process.stdout.write(`${text}\n`); }

/** Display form of a value; rounds floats to 6 places. */
function show(value) {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 1e6) / 1e6);
  }
  return JSON.stringify(value);
}

// ── stage timing ─────────────────────────────────────────────────────────────
// Wall-clock, ONLY here: nothing measured reaches a pipeline value, and the
// pipeline itself contains no clock.

const STAGES = ['feed', 'days', 'network', 'geo', 'rules', 'score', 'provenance'];

// ── the merge phases ─────────────────────────────────────────────────────────

/** A picked-`File` duck type over a zip on disk, or null when it is not cached. */
async function feedFile(zipPath, name) {
  let bytes;
  try {
    bytes = await readFile(zipPath);
  } catch {
    return null;
  }
  return typeof File === 'function'
    ? new File([bytes], name, { type: 'application/zip' })
    : Object.assign(new Blob([bytes], { type: 'application/zip' }), { name });
}

/** Distinct non-blank values of one column. */
function idSet(rows, col) {
  const out = new Set();
  for (const row of (rows || [])) {
    const v = String(row[col] ?? '').trim();
    if (v) out.add(v);
  }
  return out;
}

/**
 * `gtfs/merge.js`, asserted. Every number is additive or structural;
 * `merge.two.stopTimes` is asserted both as a value and as `a + b`.
 *
 * @returns {Promise<{results: Array<object>, skips: string[]}>}
 */
async function mergePhases() {
  /** @type {Array<{name:string,expected:string,actual:string,pass:boolean}>} */
  const results = [];
  /** @type {string[]} */
  const skips = [];
  const is = (name, got, want) => results.push({
    name, expected: show(want), actual: show(got), pass: got === want,
  });

  const cache = await openCache({ offline: false, refresh: false });

  // ── M1 · self-merge ───────────────────────────────────────────────────────
  // Identical sha256 (so `mergeOrder`'s label tie-break decides the tags) and
  // every id colliding.
  const refA = await feedFile(REFERENCE_FEED, 'ref-a.zip');
  const refB = await feedFile(REFERENCE_FEED, 'ref-b.zip');
  if (!refA || !refB) {
    skips.push(`M1 self-merge — ${path.relative(REPO, REFERENCE_FEED)} is not cached`);
  } else {
    line('  M1 · the reference feed merged with itself');
    const a = await loadFeed(refA, cache);
    const b = await loadFeed(refB, cache);

    // One source in, the SAME OBJECT out: the invariant the goldens rest on.
    is('merge.identity', (await mergeFeeds([a])) === a, true);

    /** @type {string[]} */
    const notes = [];
    /** @type {string[]} */
    const codes = [];
    const merged = await mergeFeeds([a, b], {
      onNote: (msg, code) => { notes.push(msg); codes.push(code); },
    });

    is('merge.self.stops', Object.keys(merged.stops).length, 2986);
    is('merge.self.routes', Object.keys(merged.routes).length, 50);
    is('merge.self.trips', merged.tables.trips.length, 11240);
    is('merge.self.stopTimes', stopTimesOf(merged).length, 401532);

    // Every id prefixed and still distinct: 2n values out of two copies of n.
    const cols = [
      ['stops', 'stop_id'], ['routes', 'route_id'], ['trips', 'trip_id'],
      ['trips', 'service_id'], ['trips', 'shape_id'],
    ];
    let prefixed = true;
    for (const [table, col] of cols) {
      const mine = idSet(merged.tables[table], col);
      const parts = idSet(a.tables[table], col).size + idSet(b.tables[table], col).size;
      if (mine.size !== parts) prefixed = false;
      for (const v of mine) if (!v.startsWith('f0:') && !v.startsWith('f1:')) prefixed = false;
    }
    is('merge.self.prefixes', prefixed, true);

    const kept = Object.keys(merged.tables).sort(cmpStr);
    const subset = kept.every((t) => MERGE_TABLES.includes(t));
    const fares = (merged.tables.fare_attributes || []).length;
    // The primary feed's fare rows only: the house rule quotes one price per map.
    is('merge.self.tables', subset && fares === (a.tables.fare_attributes || []).length, true);

    is('merge.self.window', `${merged.feedStart}/${merged.feedEnd}`, '20260724/20260830');
    is('merge.self.notz', notes.some((n) => /time ?zone/i.test(n)), false);
    // The same stops twice sit 0 m apart.
    is('merge.self.near', codes.includes('merge_far_apart'), false);

    const rows = feedSourceRows(mergeOrder([a, b]), null);
    is('merge.self.sources', rows.map((r) => r.tag).join(','), 'f0,f1');
  }

  // ── M2 · two real feeds ───────────────────────────────────────────────────
  const secondName = path.basename(SECOND_FEED);
  const twoA = await feedFile(REFERENCE_FEED, path.basename(REFERENCE_FEED));
  const twoB = await feedFile(SECOND_FEED, secondName);
  if (!twoA || !twoB) {
    skips.push(`M2 two feeds — ${path.relative(REPO, SECOND_FEED)} is not cached`);
  } else {
    line('  M2 · the reference feed merged with Rochester');
    const a = await loadFeed(twoA, cache);
    const b = await loadFeed(twoB, cache);
    /** @type {string[]} */
    const notes = [];
    /** @type {string[]} */
    const codes = [];
    const m = await mergeFeeds([a, b], {
      onNote: (msg, code) => { notes.push(msg); codes.push(code); },
    });
    // Grand Rapids and Rochester are ~630 km apart: warned about, never refused.
    is('merge.two.farApart', codes.includes('merge_far_apart'), true);

    is('merge.two.stops', Object.keys(m.stops).length, 2291);
    is('merge.two.routes', Object.keys(m.routes).length, 53);
    is('merge.two.trips', m.tables.trips.length, 6347);
    is('merge.two.stopTimes', stopTimesOf(m).length, 224047);
    // The same claim as a relation, so a refreshed fixture still catches row loss.
    is('merge.two.stopTimesSum', stopTimesOf(m).length,
      stopTimesOf(a).length + stopTimesOf(b).length);

    // The INTERSECTION: a union would let `dayTypes` pick a date nobody runs on.
    is('merge.two.window', `${m.feedStart}/${m.feedEnd}`, '20260729/20260828');

    const tzNote = notes.find((n) => /time ?zone/i.test(n)) || '';
    is('merge.two.timezone',
      tzNote.includes('America/New_York') && tzNote.includes('America/Chicago'), true);

    // Referential integrity; the stop_times sweep strides across both halves.
    let refsOk = true;
    for (const row of m.tables.trips) {
      if (!(String(row.route_id) in m.routes)) { refsOk = false; break; }
    }
    const services = new Set([
      ...idSet(m.tables.calendar, 'service_id'),
      ...idSet(m.tables.calendar_dates, 'service_id'),
    ]);
    for (const row of m.tables.trips) {
      if (!services.has(String(row.service_id ?? '').trim())) { refsOk = false; break; }
    }
    const st = stopTimesOf(m);
    for (let i = 0; i < st.length; i += 97) {
      if (!(st.stopId(i) in m.stops)) { refsOk = false; break; }
    }
    is('merge.two.refs', refsOk, true);

    // Content-addressed order: the argument order must not reach the output.
    const swapped = await mergeFeeds([b, a]);
    is('merge.two.deterministic',
      swapped.sha256 === m.sha256
      && Object.keys(swapped.stops).sort(cmpStr).join(' ')
        === Object.keys(m.stops).sort(cmpStr).join(' '), true);

    // ONE feed's fare table, and the merge says whose. Here the primary has fares;
    // M5 covers the primary shipping none.
    is('merge.two.fares',
      `${(m.tables.fare_attributes || []).length}/${m.fareAgency}`,
      `${(a.tables.fare_attributes || []).length}/${a.agencyName}`);

    const info = m.tables.feed_info || [];
    is('merge.two.feedinfo',
      info.length === 1
      && info[0].feed_start_date === m.feedStart
      && info[0].feed_end_date === m.feedEnd, true);
  }

  // ── M3 · end to end ───────────────────────────────────────────────────────
  // Shape checks only: a merged map is not a stable reference and must never grow
  // a golden.
  if (!MERGE_PIPELINE) {
    skips.push('M3 end-to-end — pass --merge-pipeline to run it');
  } else if (!twoA || !twoB) {
    skips.push('M3 end-to-end — the second feed is not cached');
  } else {
    line('  M3 · a merged run, end to end');
    const pipeA = await feedFile(REFERENCE_FEED, path.basename(REFERENCE_FEED));
    const pipeB = await feedFile(SECOND_FEED, secondName);
    let pipeFatal = null;
    const sink = (msg) => {
      if (msg.type === 'error' && msg.fatal) pipeFatal = `${msg.stage}: ${msg.message}`;
    };
    const opts = { source: 'merged', ...PIPELINE_OPTS };
    const rep = await runPipeline(opts, [pipeA, pipeB], sink);
    is('merge.pipe.fatal', pipeFatal, null);
    is('merge.pipe.report', Boolean(rep), true);
    if (rep) {
      const served = Number((rep.metrics || {}).servedStops) || 0;
      is('merge.pipe.servedStops', served >= 1493 && served <= 1493 + 798, true);
      const score = (rep.fitness || {}).score;
      is('merge.pipe.fitness', score !== null && score !== undefined, true);
      is('merge.pipe.zones', (rep.zones || []).length > 0
        && (rep.rankedZoneIds || []).length > 0, true);
      // Labels, not a count: a count of 2 stays green with both rows misattributed.
      is('merge.pipe.feeds',
        ((rep.provenance || {}).feeds || []).map((r) => r.label).join(','),
        `${path.basename(REFERENCE_FEED)},${secondName}`);
    }
  }

  // ── M4 · one source of three cannot be downloaded ──────────────────────────
  // Asserts the report NAMES the two feeds that loaded and nothing else: merge-order
  // indices address the loaded list, so source metadata must travel with its feed.
  if (!MERGE_PIPELINE) {
    skips.push('M4 a dead source — pass --merge-pipeline to run it');
  } else if (!twoA || !twoB) {
    skips.push('M4 a dead source — the second feed is not cached');
  } else {
    line('  M4 · three sources, the first one dead');
    const liveA = await feedFile(REFERENCE_FEED, path.basename(REFERENCE_FEED));
    const liveB = await feedFile(SECOND_FEED, secondName);
    /** @type {string[]} */
    const degradations = [];
    let deadFatal = null;
    const sink = (msg) => {
      if (msg.type === 'degraded') degradations.push(String(msg.message));
      if (msg.type === 'error' && msg.fatal) deadFatal = `${msg.stage}: ${msg.message}`;
    };
    const opts = { source: 'merged', ...PIPELINE_OPTS };
    const rep = await runPipeline(opts, [
      { kind: 'url', file: null, url: DEAD_FEED_URL, id: 'url:dead', label: 'Dead Mirror Transit', mdbId: 999 },
      { kind: 'file', file: liveA, url: null, id: 'file:a', label: 'The Rapid', mdbId: 1 },
      { kind: 'file', file: liveB, url: null, id: 'file:b', label: 'Rochester', mdbId: 2 },
    ], sink);
    is('merge.dead.fatal', deadFatal, null);
    is('merge.dead.report', Boolean(rep), true);
    const feeds = ((rep || {}).provenance || {}).feeds || [];
    is('merge.dead.labels', feeds.map((r) => r.label).join(','), 'The Rapid,Rochester');
    // Each row must describe the feed it names, not the one beside it.
    is('merge.dead.sources', feeds.map((r) => r.source).join(','),
      `${path.basename(REFERENCE_FEED)},${secondName}`);
    // One failure, one degradation line.
    is('merge.dead.degraded',
      degradations.filter((d) => d.includes('Dead Mirror Transit')).length, 1);
  }

  // ── M5 · the big pair, for the fare fallback ───────────────────────────────
  // MBTA is the primary and ships no fares; taking its table alone would silently
  // drop the `carry_fare` house rule Grand Rapids produces on its own.
  const bigFeed = MERGE_PIPELINE ? await feedFile(BIG_FEED, path.basename(BIG_FEED)) : null;
  if (!MERGE_PIPELINE) {
    skips.push('M5 the big pair — pass --merge-pipeline to run it');
  } else if (!refA || !bigFeed) {
    skips.push(`M5 the big pair — ${path.relative(REPO, BIG_FEED)} is not cached`);
  } else {
    line('  M5 · the reference feed merged with MBTA');
    const small = await loadFeed(await feedFile(REFERENCE_FEED, path.basename(REFERENCE_FEED)), cache);
    const big = await loadFeed(bigFeed, cache);
    const m = await mergeFeeds([small, big]);
    // The primary must be the fare-less feed, or the next assertion proves nothing.
    is('merge.big.primary',
      big.tables.trips.length > small.tables.trips.length
      && (big.tables.fare_attributes || []).length === 0, true);
    is('merge.big.fares',
      `${(m.tables.fare_attributes || []).length}/${m.fareAgency}`,
      `${(small.tables.fare_attributes || []).length}/${small.agencyName}`);
    // The mixed `shape_dist_traveled` case, which only this pair exercises.
    is('merge.big.stopTimes', stopTimesOf(m).length,
      stopTimesOf(small).length + stopTimesOf(big).length);
  }

  return { results, skips };
}

// ── the expansion phase ──────────────────────────────────────────────────────

/**
 * House rules an Expansion Pack Vol. 1 run may add to the plain run's: the five
 * Vol. 1 rules (rules/score.js), plus `remove_curses`, which a Vol. 1 distance gate
 * can switch on by removing a curse on a small map.
 */
const VOL1_ONLY_RULES = Object.freeze([
  'remove_curses', 'vol1_deck_mix', 'vol1_percent_bonuses', 'vol1_time_traps',
  'vol1_two_seekers', 'vol1_unsettled_cards',
]);
/** The Vol. 1 rules that fire on every ON run: they read only `EXPANSION_DECK`. */
const VOL1_ALWAYS_RULES = Object.freeze(['vol1_deck_mix', 'vol1_percent_bonuses', 'vol1_time_traps']);
const VOL1_ARGV_FLAG = '--expansion-vol1';

/** The report minus `opts`, the one key OFF identity leaves out (CONTRACT.md §(c)). */
function withoutOpts(report) {
  const { opts: _opts, ...rest } = report || {};
  return rest;
}

/** The opening tag of the element carrying `id="<id>"`, or ''. */
function openTag(html, id) {
  const m = new RegExp(`<[a-z][a-z-]*\\b[^>]*\\bid="${id}"[^>]*>`).exec(String(html));
  return m ? m[0] : '';
}

/** The inner markup of the `<tag>` carrying `id="<id>"`, or null when there is none. */
function innerOf(html, tag, id) {
  const m = new RegExp(`<${tag}\\b[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</${tag}>`)
    .exec(String(html));
  return m ? m[1] : null;
}

/** Ids in `rows`, as a sorted ' '-joined string for set comparisons. */
function idList(rows) {
  return (rows || []).map((r) => r.id).sort(cmpStr).join(' ');
}

/**
 * X1 and X2 · Expansion Pack Vol. 1. Two more runs of the feed: `expansionVol1`
 * explicitly false (X1), then true (X2). OFF is an identity with the plain run; ON is
 * asserted as shapes and relations to OFF, never goldens.
 *
 * @param {Uint8Array} bytes the feed zip
 * @param {Object} plain the plain run's report
 * @param {{degradations: string[], errors: string[], logs: string[]}} plainStream
 * @returns {Promise<Array<object>>}
 */
async function expansionPhase(bytes, plain, plainStream) {
  /** @type {Array<{name:string,expected:string,actual:string,pass:boolean}>} */
  const results = [];
  const xis = (name, got, want) => results.push({
    name, expected: show(want), actual: show(got), pass: got === want,
  });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // Imported here, not at the top, so `--no-expansion` runs the goldens without them.
  const { renderCurses, renderExpansionRerun } = await import('../render/deck.js');
  const { renderYourGame } = await import('../render/verdict.js');
  const { renderStrategy } = await import('../render/strategy.js');
  const { EXPANSION_CURSES, EXPANSION_INTERPRETATIONS } = await import('../rules/catalogue.js');

  const run = async (flag) => {
    const stream = { fatal: null, degradations: [], codes: [], errors: [], logs: [] };
    const src = typeof File === 'function'
      ? new File([bytes], path.basename(FEED_PATH), { type: 'application/zip' })
      : Object.assign(new Blob([bytes], { type: 'application/zip' }),
        { name: path.basename(FEED_PATH) });
    const opts = { source: path.basename(FEED_PATH), ...PIPELINE_OPTS, expansionVol1: flag };
    let rep = null;
    try {
      rep = await runPipeline(opts, src, (msg) => {
        if (msg.type === 'degraded') {
          stream.degradations.push(msg.message);
          stream.codes.push(msg.code);
        } else if (msg.type === 'error') {
          stream.errors.push(`${msg.stage}: ${msg.message}`);
          if (msg.fatal) stream.fatal = `${msg.stage}: ${msg.message}`;
        } else if (msg.type === 'log') {
          stream.logs.push(`[${msg.level}] ${msg.message}`);
        }
      });
    } catch (err) {
      stream.fatal = err && err.stack ? err.stack : String(err);
    }
    return [rep, stream];
  };
  const argvOf = (rep) => (((rep || {}).provenance || {}).argv || []).map(String);
  const interpIds = (rep) => (((rep || {}).provenance || {}).interpretations || []).map((r) => r.id);

  // ── OFF: the flag explicitly false is the plain run, byte for byte ─────────
  line('  X1 · the same feed with expansionVol1 explicitly false');
  const [off, offStream] = await run(false);
  xis('off.fatal', offStream.fatal, null);
  xis('off.report', Boolean(off), true);
  if (!off) return results;
  // The worker's default: the plain run never named the option.
  xis('plain.opts.default', (plain.opts || {}).expansionVol1, false);
  xis('off.opts', (off.opts || {}).expansionVol1, false);
  xis('off.identity', same(withoutOpts(off), withoutOpts(plain)), true);
  xis('off.degradations', same(offStream.degradations, plainStream.degradations), true);
  xis('off.errors', same(offStream.errors, plainStream.errors), true);
  xis('off.logs', same(offStream.logs, plainStream.logs), true);
  xis('off.renderCurses', renderCurses(off) === renderCurses(plain), true);
  xis('off.renderYourGame', renderYourGame(off) === renderYourGame(plain), true);
  xis('off.renderStrategy', renderStrategy(off) === renderStrategy(plain), true);
  xis('off.argv', argvOf(off).includes(VOL1_ARGV_FLAG), false);
  xis('off.curses', (off.curses || []).length, 24);
  // The identities above compare two runs of the same code, so a leak into both would
  // pass them. Nothing of the pack may appear on a base-game run at all.
  const packWords = /Expansion Pack|Vol\. 1|vol1|data-pack/;
  xis('off.no_pack_data', packWords.test(JSON.stringify(withoutOpts(off))), false);
  xis('off.no_pack_markup',
    packWords.test(renderCurses(off) + renderYourGame(off) + renderStrategy(off)), false);
  // Nor in the log stream, which `off.logs` compares with itself: the expansion block in
  // worker.js (the station clearance and the expansion audit) logs under its own prefix.
  xis('off.no_pack_logs',
    offStream.logs.some((l) => /rules \(expansion\)|Expansion Pack|Vol\. 1|vol1/.test(l)), false);

  // ── ON: shapes, and relations to OFF ───────────────────────────────────────
  line('  X2 · the same feed with Expansion Pack Vol. 1 on');
  const [on, onStream] = await run(true);
  xis('on.fatal', onStream.fatal, null);
  xis('on.report', Boolean(on), true);
  if (on) {
    const base = off.curses || [];
    const curses = on.curses || [];
    const pack = curses.slice(base.length);
    xis('on.opts', (on.opts || {}).expansionVol1, true);
    // The expansion audit runs in its own guard; a throw there degrades `expansion_audit_failed`.
    xis('on.audit_failed', onStream.codes.includes('audit_failed'), false);
    xis('on.expansion_audit_failed', onStream.codes.includes('expansion_audit_failed'), false);
    xis('on.degradations', same(onStream.degradations, offStream.degradations), true);

    // Base rows in CURSES order, then Vol. 1 rows in EXPANSION_CURSES order.
    xis('on.curses', curses.length, 74);
    xis('on.unique_ids', new Set(curses.map((c) => c.id)).size, 74);
    xis('on.base_rows', same(curses.slice(0, base.length), base), true);
    xis('on.order',
      pack.map((c) => c.id).join(' ') === EXPANSION_CURSES.map((c) => c.id).join(' '), true);
    const extra = ['pack', 'spending', 'unmeasured', 'unsettled'];
    xis('on.row_fields',
      pack.every((c) => c.pack === 'vol1' && typeof c.spending === 'boolean'
        && typeof c.unmeasured === 'boolean' && typeof c.unsettled === 'boolean')
      && curses.slice(0, base.length).every((c) => extra.every((k) => !(k in c))), true);
    xis('on.pred_anchors', (renderCurses(on).match(/id="pred-/g) || []).length, 74);

    // Curses feed only the house rules: nothing that scores the map may move.
    xis('on.fitness', same(on.fitness, off.fitness), true);
    xis('on.rankedZoneIds', same(on.rankedZoneIds, off.rankedZoneIds), true);
    xis('on.findings', same(on.findings, off.findings), true);
    xis('on.zoneScores', same(on.zoneScores, off.zoneScores), true);

    const offRecs = (off.recommendations || []).map((r) => r.id);
    const onRecs = (on.recommendations || []).map((r) => r.id);
    xis('on.recs_superset', offRecs.every((id) => onRecs.includes(id)), true);
    xis('on.recs_vol1_only',
      onRecs.filter((id) => !offRecs.includes(id)).every((id) => VOL1_ONLY_RULES.includes(id)), true);
    xis('on.recs_always', VOL1_ALWAYS_RULES.every((id) => onRecs.includes(id)), true);
    const prios = (on.recommendations || []).map((r) => r.priority);
    xis('on.rec_priorities', new Set(prios).size === prios.length, true);

    // The argv echo is the flag, and only the flag.
    const onArgv = argvOf(on);
    xis('on.argv', onArgv.filter((a) => a === VOL1_ARGV_FLAG).length, 1);
    xis('on.argv_rest', same(onArgv.filter((a) => a !== VOL1_ARGV_FLAG), argvOf(off)), true);

    // Interpretations: OFF's list plus every Vol. 1 row, each Vol. 1 curse id a curse link.
    const vol1Interp = EXPANSION_INTERPRETATIONS.map((r) => r.id);
    xis('on.interpretations',
      !interpIds(off).some((id) => vol1Interp.includes(id))
      && same(interpIds(on).filter((id) => !vol1Interp.includes(id)), interpIds(off))
      && vol1Interp.every((id) => interpIds(on).includes(id)), true);
    const packIds = EXPANSION_CURSES.map((c) => c.id);
    const links = (((on.provenance || {}).interpretations) || [])
      .filter((r) => vol1Interp.includes(r.id))
      .flatMap((r) => r.affectLinks || [])
      .filter((l) => packIds.includes(l.id));
    xis('on.interp_links', links.length > 0 && links.every((l) => l.kind === 'curse'), true);

    // The dead world leaves geo unavailable. The four distance gates still decide from
    // the stations' diameter and the border box (emptyGeoData keeps it), and
    // Hide-And-Seek-Ception's clearance row from the feed's stops and the border, all
    // with no OSM degrade; exactly the count rows degrade `osm_unavailable`; no other row
    // degrades.
    const NON_OSM = ['distance_gate', 'station_clearance'];
    const gateIds = EXPANSION_CURSES.filter((c) => c.predicateKey === 'distance_gate')
      .map((c) => c.id);
    const countIds = EXPANSION_CURSES
      .filter((c) => c.predicateKey !== null && !NON_OSM.includes(c.predicateKey))
      .map((c) => c.id);
    const gates = pack.filter((c) => gateIds.includes(c.id));
    xis('on.gate_rows', gates.length, 4);
    xis('on.gate_no_osm', gates.every((c) => !String(c.degrade || '').startsWith('osm_')), true);
    xis('on.gate_evaluated', gates.every((c) => c.degrade === null), true);
    const unavailable = pack.filter((c) => c.degrade === 'osm_unavailable');
    xis('on.osm_unavailable', unavailable.length, 8);
    xis('on.osm_rows', idList(unavailable),
      'archaeologist bargain_hunter curious_explorer grass_toucher planespotter pomologist '
      + 'post_office seabird');
    xis('on.other_degrades',
      pack.filter((c) => c.degrade !== null && c.degrade !== 'osm_unavailable').length, 0);
    // Hide-And-Seek-Ception is measured from the feed on every ON run, map files or not.
    const hsc = pack.find((c) => c.id === 'hide_and_seek_ception');
    xis('on.hsc_measured', Boolean(hsc) && hsc.count === null && hsc.degrade === null
      && (hsc.action === 'keep' || hsc.action === 'warn')
      && String(hsc.predicate).startsWith('GTFS: ')
      && (hsc.facts || []).some((f) => String(f.text).endsWith(' of the border clear of stops')
        || f.text === 'none inside the border'), true);
    // worker.js measures it once, inside the expansion guard, and logs that it did.
    xis('on.clearance_log', onStream.logs.filter((l) =>
      l.startsWith('[info] rules (expansion): ground away from stations: ')).length, 1);
    xis('on.unmeasured_rows', idList(pack.filter((c) => c.unmeasured === true)),
      'anonymous_benefactor queue quill shrewd_critic');
    // An OSM count never removes a Vol. 1 curse, nor does the station clearance, and no
    // Vol. 1 row is a player's choice.
    xis('on.no_osm_removal',
      pack.every((c) => c.action !== 'player-choice'
        && !((countIds.includes(c.id) || c.id === 'hide_and_seek_ception')
          && c.action === 'remove')), true);

    // §08's re-run offer, a block of its own beside renderCurses.
    const offer = (rep) => renderExpansionRerun(rep);
    xis('rerun.off.label', offer(off).includes('Re-run with Expansion Pack Vol. 1'), true);
    xis('rerun.on.label', offer(on).includes('Re-run without it'), true);
    xis('rerun.url.enabled',
      openTag(offer(off), 'expansion-rerun') !== ''
      && !/\sdisabled(?=[\s>])/.test(openTag(offer(off), 'expansion-rerun'))
      && innerOf(offer(off), 'p', 'expansion-note') === '', true);
    const fileOffer = offer({ ...on, sourceKinds: ['file'] });
    xis('rerun.file.disabled',
      /\sdisabled(?=[\s>])/.test(openTag(fileOffer, 'expansion-rerun'))
      && (innerOf(fileOffer, 'p', 'expansion-note') || '').includes('Re-run needs a URL feed'),
      true);
    xis('rerun.no_curses', offer({ ...off, curses: [] }), '');
  }
  return results;
}

async function main() {
  let bytes;
  try {
    bytes = await readFile(FEED_PATH);
  } catch (err) {
    process.stderr.write(`smoke: cannot read reference feed ${FEED_PATH}\n`
      + `       ${err.message}\n`);
    return 2;
  }

  // `_s1ReadSource` (gtfs/feed.js) duck-types a picked `File` as a named `Blob`;
  // `File` is used when available so the harness follows the browser path exactly.
  const source = typeof File === 'function'
    ? new File([bytes], path.basename(FEED_PATH), { type: 'application/zip' })
    : Object.assign(new Blob([bytes], { type: 'application/zip' }),
      { name: path.basename(FEED_PATH) });

  const options = { source: path.basename(FEED_PATH), ...PIPELINE_OPTS };

  const t0 = performance.now();
  let mark = t0;
  /** @type {Array<[string, number]>} */
  const timings = [];
  /** @type {string[]} */
  const degradations = [];
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} the log stream, for X1's OFF identity; printed as before */
  const logs = [];
  let fatal = null;

  const emit = (msg) => {
    switch (msg.type) {
      case 'stage': {
        const now = performance.now();
        timings.push([msg.stage, now - mark]);
        mark = now;
        break;
      }
      case 'degraded':
        degradations.push(msg.message);
        break;
      case 'error':
        errors.push(`${msg.stage}: ${msg.message}`);
        if (msg.fatal) fatal = `${msg.stage}: ${msg.message}`;
        break;
      case 'log':
        logs.push(`[${msg.level}] ${msg.message}`);
        if (!QUIET) process.stderr.write(`${colour(DIM, `  [${msg.level}] ${msg.message}`)}\n`);
        break;
      default:
        break;
    }
  };

  line(`smoke: ${path.relative(REPO, FEED_PATH)}  (map files: ${DEAD_WORLD_URL})`);
  line('');

  let report;
  try {
    report = await runPipeline(options, source, emit);
  } catch (err) {
    process.stderr.write(`smoke: pipeline threw: ${err && err.stack ? err.stack : err}\n`);
    return 1;
  }
  const elapsed = performance.now() - t0;

  // ── stage timings ─────────────────────────────────────────────────────────
  line('Stage timings');
  for (const name of STAGES) {
    const row = timings.find((t) => t[0] === name);
    const ms = row ? row[1] : null;
    const bar = ms === null ? '—' : `${(ms / 1000).toFixed(2)}s`;
    line(`  ${name.padEnd(12)} ${bar.padStart(8)}`);
  }
  line(`  ${'TOTAL'.padEnd(12)} ${`${(elapsed / 1000).toFixed(2)}s`.padStart(8)}`);
  line('');

  if (fatal) {
    process.stderr.write(`smoke: FATAL ${fatal}\n`);
    return 1;
  }
  if (!report) {
    process.stderr.write('smoke: pipeline returned no report\n');
    return 1;
  }

  // ── the golden numbers ─────────────────
  const m = report.metrics || {};
  const exact = [
    ['served_stops', m.servedStops, 1490],
    ['routes', m.routes, 24],
    ['trips', m.trips, 1699],
    ['zones', (report.zones || []).length, 319],
    ['hub stop_id', report.hub ? report.hub.stopId : null, '1'],
    ['size', report.size ? report.size.name : null, 'medium'],
  ];
  const approx = [
    ['hull_sq_mi', (Number(m.hullSqM) || 0) / SQM_PER_SQMI, 160.1, 0.5],
    ['t90_min', Number(m.t90Min) || 0, 76.8, 1.0],
    ['hub_route_share', report.hub ? report.hub.routeShare : null, 0.750, 0.01],
  ];

  // The scoring layer, measured as a fixed baseline against the reference feed with
  // the OSM layer unreachable (which the dead-world bucket above reproduces). Every
  // value is exact integer tenths: a 0.1 drift is a bug in a ramp, `tenths()`, or renormalisation.
  const fit = report.fitness || {};
  exact.push(
    ['fitness.score', fit.score === undefined ? null : fit.score, 76.0],
    ['fitness.available', fit.availablePoints === undefined ? null : fit.availablePoints, 75.0],
    ['fitness.band', fit.band || null, 'Strong map'],
    ['fitness.cappedBy', fit.cappedBy === undefined ? null : fit.cappedBy, null],
    ['ranked_zones', (report.rankedZoneIds || []).length, 315],
    ['dossiers', (report.dossierZoneIds || []).length, 13],
    ['findings', (report.findings || []).length, 13],
    ['house_rules', (report.recommendations || []).length, 10],
    ['top_zone', (report.rankedZoneIds || [])[0] || null, '6496'],
    ['top_zone_tenths',
      report.zoneScores && report.rankedZoneIds && report.rankedZoneIds.length
        ? report.zoneScores[report.rankedZoneIds[0]].overallTenths : null,
      976],
  );

  /** @type {Array<{name:string,expected:string,actual:string,pass:boolean}>} */
  const results = [];
  for (const [name, got, want] of exact) {
    results.push({
      name, expected: show(want), actual: show(got), pass: got === want,
    });
  }
  for (const [name, got, want, tol] of approx) {
    const ok = got !== null && got !== undefined && Number.isFinite(Number(got))
      && Math.abs(Number(got) - want) <= tol;
    results.push({
      name, expected: `${want} ±${tol}`, actual: show(got), pass: ok,
    });
  }

  line('Golden numbers (measured baseline, plus a measured scoring set)');
  for (const r of results) {
    const tag = r.pass ? colour(GREEN, 'PASS') : colour(RED, 'FAIL');
    line(`  ${tag}  ${r.name.padEnd(17)} expected ${r.expected.padEnd(14)} actual ${r.actual}`);
  }
  line('');

  // ── structural sanity, reported but not asserted ──────────────────────────
  line('Pipeline shape');
  line(`  days              ${(report.days || []).length}`);
  line(`  routeHeadways     ${(report.routeHeadways || []).length}`);
  line(`  travelSamples     ${(report.travelSamples || []).length}`);
  line(`  stops (map layer) ${(report.stops || []).length}`);
  line(`  questions         ${(report.questions || []).length}`);
  line(`  curses            ${(report.curses || []).length}`);
  line(`  questionOrder     ${JSON.stringify(report.questionOrder || [])}`);
  line(`  questionFunnel    ${JSON.stringify(report.questionFunnel || [])}`);
  line(`  fitness.score     ${report.fitness ? show(report.fitness.score) : 'null (no score.js)'}`);
  line(`  provenance        ${report.provenance ? 'present' : 'null (no score.js)'}`);
  line('');

  if (degradations.length) {
    line('Degradations');
    for (const d of degradations) line(`  · ${d}`);
    line('');
  }
  if (errors.length) {
    line('Non-fatal errors');
    for (const e of errors) line(`  · ${e}`);
    line('');
  }

  // ── B1 · a supplied border ────────────────────────────────────────────────
  // The same feed with `borderBbox` clipping the south fifth. Every assertion is a
  // relation to the plain run or a shape.
  /** @type {Array<{name:string,expected:string,actual:string,pass:boolean}>} */
  const borderResults = [];
  {
    line('The in-play set (CONTRACT.md §(b) Metrics "Stop set")');
    const bis = (name, got, want) => borderResults.push({
      name, expected: show(want), actual: show(got), pass: got === want,
    });

    // The in-play Border and Metrics fields read off the PLAIN run, where the set
    // is null and these describe the whole feed. Kept out of the goldens.
    const b = report.border || {};
    bis('plain.trimmedStopIds', Array.isArray(b.trimmedStopIds), true);
    bis('plain.derivation', b.derivation || null, 'reach');
    bis('plain.rawBbox', Array.isArray(b.rawBbox) && b.rawBbox.length === 4, true);
    bis('plain.allServedStops', m.allServedStops, 1490);
    bis('plain.inPlayFallback', m.inPlayFallback, false);
    // `suggestBorder` on the reference feed: 1,484 of 1,490 stops are within one
    // hiding period of Central Station, a 0.4 % trim under `SUGGEST_MIN_TRIM_SHARE`,
    // so the field is present and null. A run that offers a border here has moved
    // the reach model or the threshold.
    bis('plain.suggestedBorder', 'suggestedBorder' in report && report.suggestedBorder === null, true);

    line('  B1 · the same feed inside a border clipping the south fifth');
    let clipFatal = null;
    const clipSource = typeof File === 'function'
      ? new File([bytes], path.basename(FEED_PATH), { type: 'application/zip' })
      : Object.assign(new Blob([bytes], { type: 'application/zip' }),
        { name: path.basename(FEED_PATH) });
    const clipOpts = {
      source: path.basename(FEED_PATH), ...PIPELINE_OPTS, borderBbox: Array.from(BORDER_CLIP_BBOX),
    };
    let clipped = null;
    try {
      clipped = await runPipeline(clipOpts, clipSource, (msg) => {
        if (msg.type === 'error' && msg.fatal) clipFatal = `${msg.stage}: ${msg.message}`;
      });
    } catch (err) {
      clipFatal = err && err.stack ? err.stack : String(err);
    }
    bis('border.fatal', clipFatal, null);
    bis('border.report', Boolean(clipped), true);
    if (clipped) {
      const cm = clipped.metrics || {};
      const cb = clipped.border || {};
      const allServed = Number(m.servedStops) || 0;
      const served = Number(cm.servedStops) || 0;
      // Fewer than the feed, above the fallback floor: a trim, not a miss.
      bis('border.served_stops', served < allServed && served > 0.5 * allServed, true);
      bis('border.allServedStops', cm.allServedStops, 1490);
      bis('border.inPlayFallback', cm.inPlayFallback, false);
      bis('border.size', clipped.size ? clipped.size.name : null, 'medium');
      bis('border.derivation', cb.derivation || null, 'option');
      bis('border.padM', cb.padM, 0);
      bis('border.bbox', JSON.stringify(cb.bbox), JSON.stringify(BORDER_CLIP_BBOX));
      bis('border.rawBbox', JSON.stringify(cb.rawBbox), JSON.stringify(cb.bbox));
      bis('border.trimmedStopIds', Array.isArray(cb.trimmedStopIds), true);
      // The stop table is the in-play set: nothing south of the box may appear.
      const [bs, bw, bn, be] = BORDER_CLIP_BBOX;
      const inside = (r) => bs <= r.lat && r.lat <= bn && bw <= r.lon && r.lon <= be;
      bis('border.stops_inside', (clipped.stops || []).every(inside), true);
      bis('border.stops_rows', (clipped.stops || []).length, served);
      // The hub run covers the whole network, so reach counts must be narrowed to
      // the set too: §05 and A2 print them against `servedStops`, and a count can
      // never exceed its own denominator.
      bis('border.reach_le_served', cm.reachWithinHidingPeriod <= served, true);
      bis('border.reach_by_size_le_served',
        Object.values(cm.reachWithinHidingPeriodBySize || {}).every((n) => n <= served), true);
      // Zone MEMBERS are the in-play set too, not just centres: a clipped stop must
      // not feed a zone's headway or the strategy view's stop count.
      const known = new Set((clipped.stops || []).map((r) => r.stopId));
      bis('border.zone_members_in_play',
        (clipped.zones || []).every((z) => (z.stopIds || []).every((sid) => known.has(sid))), true);
      bis('border.zones_fewer', (clipped.zones || []).length < (report.zones || []).length, true);
      // Central Station is well inside the box, so the hub is unchanged.
      bis('border.hub', clipped.hub ? clipped.hub.stopId : null, '1');
    }
    for (const r of borderResults) {
      const tag = r.pass ? colour(GREEN, 'PASS') : colour(RED, 'FAIL');
      line(`  ${tag}  ${r.name.padEnd(24)} expected ${r.expected.padEnd(12)} actual ${r.actual}`);
    }
    line('');
  }

  // ── X1 and X2 · Expansion Pack Vol. 1 ────────────────────────────────────
  // The same feed with `expansionVol1` explicitly false, then true. Reported on its
  // own line, like BORDER, and never counted in SUMMARY.
  /** @type {Array<{name:string,expected:string,actual:string,pass:boolean}>} */
  let expansionResults = [];
  if (!NO_EXPANSION) {
    line('Expansion Pack Vol. 1 (the expansionVol1 option)');
    try {
      expansionResults = await expansionPhase(bytes, report, { degradations, errors, logs });
    } catch (err) {
      process.stderr.write(`smoke: expansion phase threw: ${err && err.stack ? err.stack : err}\n`);
      return 1;
    }
    for (const r of expansionResults) {
      const tag = r.pass ? colour(GREEN, 'PASS') : colour(RED, 'FAIL');
      line(`  ${tag}  ${r.name.padEnd(24)} expected ${r.expected.padEnd(12)} actual ${r.actual}`);
    }
    line('');
  }

  // ── the merge phases ──────────────────────────────────────────────────────
  // Reported on their own line so the goldens stay legible.
  /** @type {Array<{name:string,expected:string,actual:string,pass:boolean}>} */
  let mergeResults = [];
  /** @type {string[]} */
  let mergeSkips = [];
  if (!NO_MERGE) {
    line('Merging several feeds into one (gtfs/merge.js)');
    try {
      ({ results: mergeResults, skips: mergeSkips } = await mergePhases());
    } catch (err) {
      process.stderr.write(`smoke: merge phase threw: ${err && err.stack ? err.stack : err}\n`);
      return 1;
    }
    for (const r of mergeResults) {
      const tag = r.pass ? colour(GREEN, 'PASS') : colour(RED, 'FAIL');
      line(`  ${tag}  ${r.name.padEnd(24)} expected ${r.expected.padEnd(12)} actual ${r.actual}`);
    }
    for (const skip of mergeSkips) line(`  ${colour(DIM, 'SKIP')}  ${skip}`);
    line('');
  }

  const failed = results.filter((r) => !r.pass);
  const borderFailed = borderResults.filter((r) => !r.pass);
  const mergeFailed = mergeResults.filter((r) => !r.pass);
  const expansionFailed = expansionResults.filter((r) => !r.pass);
  if (JSON_OUT) {
    process.stdout.write(`${JSON.stringify({
      mode: NO_MERGE ? 'goldens' : (MERGE_PIPELINE ? 'goldens+merge+pipeline' : 'goldens+merge'),
      results,
      borderResults,
      expansionResults,
      mergeResults,
      mergeSkips,
      degradations,
      errors,
    }, null, 2)}\n`);
  }
  line(failed.length
    ? colour(RED, `SUMMARY: ${results.length - failed.length}/${results.length} golden numbers pass `
      + `— ${failed.map((f) => f.name).join(', ')} FAILED`)
    : colour(GREEN, `SUMMARY: ${results.length}/${results.length} golden numbers pass`));
  line(borderFailed.length
    ? colour(RED, `BORDER:  ${borderResults.length - borderFailed.length}/${borderResults.length} `
      + `border assertions pass — ${borderFailed.map((f) => f.name).join(', ')} FAILED`)
    : colour(GREEN, `BORDER:  ${borderResults.length}/${borderResults.length} border assertions pass`));
  if (!NO_EXPANSION) {
    const n = expansionResults.length;
    line(expansionFailed.length
      ? colour(RED, `EXPANSION: ${n - expansionFailed.length}/${n} expansion assertions pass `
        + `— ${expansionFailed.map((f) => f.name).join(', ')} FAILED`)
      : colour(GREEN, `EXPANSION: ${n}/${n} expansion assertions pass`));
  }
  if (!NO_MERGE) {
    const n = mergeResults.length;
    const skipTail = mergeSkips.length ? ` (${mergeSkips.length} skipped)` : '';
    line(mergeFailed.length
      ? colour(RED, `MERGE:   ${n - mergeFailed.length}/${n} merge assertions pass${skipTail} `
        + `— ${mergeFailed.map((f) => f.name).join(', ')} FAILED`)
      : colour(GREEN, `MERGE:   ${n}/${n} merge assertions pass${skipTail}`));
  }

  return (failed.length || borderFailed.length || mergeFailed.length || expansionFailed.length)
    ? 1 : 0;
}

process.exitCode = await main();
