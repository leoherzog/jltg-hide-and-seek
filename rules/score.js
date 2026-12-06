/**
 * rules/score.js — the scoring layer: ramps, the 100-point city fitness model,
 * the per-zone rating, findings, house rules and the provenance block.
 *
 * Worker side, no DOM. From `tenths()` onward every number is an integer number
 * of tenths of a point, so printed rows always add up to the printed total.
 * Degradation is drop-and-renormalise, never impute: an unavailable metric
 * leaves the denominator rather than scoring zero.
 *
 * CONTRACT.md §(a), §(b) "Scoring layer", §(d) stages 6 and 7.
 */

import {
  GENERATOR, VERSION, M_PER_MILE, SEEKER_SAMPLE_CAP,
  FINDING_MINUS_BELOW, FINDING_PLUS_ABOVE, FITNESS_MIN_AVAILABLE_POINTS,
  cmpStr, rhu, num, pct, mins, miles, hhmm, quantile, fillPct, fare, capWord, shapeWord,
} from '../lib/core.js';
import { bboxOf, bboxContains, Projection } from '../lib/geo.js';
import { cacheBackend } from '../lib/cache.js';
import { busiestDay } from '../gtfs/service.js';
import {
  QUESTIONS, CURSES, INTERPRETATIONS,
  EXPANSION_CURSES, EXPANSION_INTERPRETATIONS, EXPANSION_DECK,
} from './catalogue.js';
import {
  globalQuestionOrder, s3JointBlockShare, s3ReferenceSeeker, s3Answer, s3Join,
} from './audit.js';

/** `sorted(dict)` — a plain object's keys in code-point order. */
function sortedKeys(obj) {
  return obj ? Object.keys(obj).sort(cmpStr) : [];
}

/** A defaulting getter, without inheriting from `Object.prototype`. */
function get(obj, key) {
  if (obj === null || obj === undefined) return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/** A defaulting getter for count-like tables. */
function getNum(obj, key, fallback = 0) {
  const v = get(obj, key);
  return (v === undefined || v === null) ? fallback : v;
}

// ── ramps: the only shaping functions in the scoring path ────────────────────

/**
 * Monotone increasing, clamped: `lo`→0, `hi`→1.
 * @param {number} x @param {number} lo @param {number} hi @returns {number}
 */
export function ramp(x, lo, hi) {
  if (hi === lo) return x >= hi ? 1.0 : 0.0;
  return Math.min(1.0, Math.max(0.0, (x - lo) / (hi - lo)));
}

/**
 * Monotone decreasing, clamped: `good`→1, `bad`→0.
 * @param {number} x @param {number} good @param {number} bad @returns {number}
 */
export function rramp(x, good, bad) {
  return ramp(-x, -bad, -good);
}

/**
 * 0 below `a`, ramp `a`→`b`, 1 across `[b, c]`, ramp down `c`→`d`, 0 above `d`.
 * @param {number} x
 * @param {number} a @param {number} b @param {number} c @param {number} d
 * @returns {number}
 */
export function plateau(x, a, b, c, d) {
  if (x < b) return ramp(x, a, b);
  if (x <= c) return 1.0;
  return rramp(x, c, d);
}

/**
 * Convert a ramp output to integer tenths of a point: `floor(frac * max * 10 + 0.5)`.
 * @param {number} fraction @param {number} maxPoints @returns {number}
 */
export function tenths(fraction, maxPoints) {
  return Math.trunc(Math.floor(fraction * maxPoints * 10 + 0.5));
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · CITY FITNESS
// ═══════════════════════════════════════════════════════════════════════════════

/** `S3_BANDS`: `[threshold, name, advice]`, descending. */
export const S3_BANDS = Object.freeze([
  Object.freeze([80.0, 'Excellent map', 'Play it as written; no house rules required.']),
  Object.freeze([65.0, 'Strong map', 'A few house rules and it plays well.']),
  Object.freeze([50.0, 'Playable with house rules',
    'The house rules below are required, not optional.']),
  Object.freeze([35.0, 'Marginal',
    'Expect substantial modification: shrink the map or change the game size.']),
  Object.freeze([0.0, 'Not recommended as a transit game',
    "Consider the rulebook's cars or on-foot variant."]),
]);

/** Greedy zone-selection count per size band (small/medium/large). */
export const S3_GREEDY_K = Object.freeze({ small: 3, medium: 4, large: 5 });

/**
 * Fitness metrics that are a pure function of the timetable. On an
 * OSM-synthesized source (`metrics.assumedSchedule`) they would only grade the
 * assumed headways and calendar, so they are dropped (`available: false`, out of
 * the denominator per CONTRACT.md's degradation ladder), never imputed or
 * discounted. Metrics that ride real geometry through an assumed wait (C2, the
 * RAPTOR zone axes) stay, relabelled `interp` or covered by the `osm_synth_*`
 * interpretation rows. The zone-score twin is the S3 row in `scoreZones`.
 * Together they leave `availablePoints` at 75, above the 60-point headline floor.
 */
const S3_ASSUMED_TIMETABLE_METRICS = Object.freeze(['C1', 'C3', 'D1', 'D2', 'D3', 'E1', 'E2']);

/** The sentence a dropped-for-assumed-schedule metric carries instead of its note. */
const S3_ASSUMED_DROP_NOTE = 'Not measured on this run: the timetable behind this number was '
  + 'synthesized from OpenStreetMap — assumed headways over an assumed 06:00–22:00 window on a '
  + 'uniform calendar — so the number would only restate that assumption. Dropped and the '
  + 'denominator renormalised, never imputed.';

/**
 * One scored row. `frac` is the ramp output; points are integer tenths from here on.
 *
 * @param {string} mid @param {string} name @param {number|null} raw @param {string} unit
 * @param {number|null} frac @param {number} maxPoints
 * @param {'ramp'|'rramp'|'plateau'|'table'} kind @param {number[]} args
 * @param {'rulebook'|'feed'|'interp'} source @param {string} note
 * @param {boolean} [available]
 * @param {string|null} [degrade] the `DegradeCode` when unavailable; `not_evaluated` if omitted
 * @returns {Object} a `Metric`
 */
function s3Metric(mid, name, raw, unit, frac, maxPoints, kind, args, source, note,
  available = true, degrade = null) {
  const points = (available && frac !== null && frac !== undefined)
    ? tenths(frac, maxPoints) : 0;
  return {
    id: mid,
    name,
    raw: (raw === null || raw === undefined) ? null : rhu(Number(raw), 4),
    unit,
    pointsTenths: points,                              // points_tenths
    maxTenths: Math.trunc(rhu(maxPoints * 10)),        // max_tenths
    ramp: { kind, args: args.map((a) => Number(a)) },
    source,
    note,
    available,
    degrade: available ? null : (degrade || 'not_evaluated'),
  };
}

/**
 * The four B-metric inputs, from the audit rows. `unknown` never enters a denominator,
 * and `unaskable` must not be folded into the functional pool: it cannot be asked.
 * @param {Object[]} questions @param {Object} size @returns {Object}
 */
function s3QuestionStats(questions, size) {
  const scored = questions.filter((q) => q.status !== 'unknown');
  const total = scored.length;
  const functional = scored.filter((q) => q.status === 'functional');
  const weak = scored.filter((q) => q.status === 'weak');
  const liveShare = total ? (functional.length + 0.5 * weak.length) / total : null;

  /** @type {Object<string, {n: number, functional: number, dead: number}>} */
  const perCat = Object.create(null);
  for (const q of scored) {
    let row = get(perCat, q.category);
    if (row === undefined) { row = { n: 0, functional: 0, dead: 0 }; perCat[q.category] = row; }
    row.n += 1;
    if (q.status === 'functional') row.functional += 1;
    if (q.status === 'dead' || q.status === 'degenerate') row.dead += 1;
  }

  const cats = sortedKeys(perCat);
  let deep = 0;
  let anyLive = 0;
  for (const cat of cats) {
    if (perCat[cat].functional >= 2) deep += 1;
    if (perCat[cat].functional >= 1) anyLive += 1;
  }
  const depth = size.categoryCount ? deep / size.categoryCount : null;

  // Sum a *sorted* copy of the list so the float accumulation order is fixed.
  const qualities = functional.map((q) => q.quality).sort((a, b) => a - b);
  let meanQuality = null;
  if (qualities.length) {
    let acc = 0.0;
    for (const v of qualities) acc += v;
    meanQuality = acc / qualities.length;
  }

  let randomize = null;
  if (total) {
    randomize = 0.0;
    for (const cat of cats) {
      const row = perCat[cat];
      randomize += (row.n / total) * (row.n ? row.dead / row.n : 0.0);
    }
  }

  return {
    total,
    liveShare,                          // live_share
    categoryDepth: depth,               // category_depth
    categoriesWithLive: anyLive,        // categories_with_live
    meanQuality,                        // mean_quality
    randomizeRisk: randomize,           // randomize_risk
  };
}

/**
 * The metric view for one service day: the head table, overlaid with that day's values.
 * @param {Object} metrics @param {string|null} dayKey @param {Object} size @returns {Object}
 */
function s3View(metrics, dayKey, size) {
  const view = Object.assign(Object.create(null), metrics);
  if (dayKey) {
    const day = get(get(metrics, 'perDay') || {}, dayKey);
    if (day) Object.assign(view, day);
  }
  for (const base of ['reachableZoneShare', 'eveningZoneShare', 'reachWithinHidingPeriod']) {
    const bySize = get(view, `${base}BySize`);
    if (bySize && typeof bySize === 'object' && get(bySize, size.name) !== undefined) {
      view[base] = bySize[size.name];
    }
  }
  const bySize = get(metrics, 'playableDayWeightBySize');
  if (bySize && typeof bySize === 'object' && get(bySize, size.name) !== undefined) {
    view.playableDayWeight = bySize[size.name];
  }
  return view;
}

/**
 * The largest share of served stops any single route reaches, on the best day.
 * Per-route trip totals are not on the metric table, so the one-route cap uses
 * stop reach (the `one_route_cap_is_stop_share` interpretation).
 * @param {Object[]} days @returns {number}
 */
function s3OneRouteShare(days) {
  if (!days || !days.length) return 0.0;
  const best = busiestDay(days);
  const served = best.servedStopIds;
  if (!served.length) return 0.0;
  /** @type {Map<string, number>} */
  const reach = new Map();
  for (const sid of served) {
    for (const rid of best.stopDays[sid].routes) reach.set(rid, (reach.get(rid) || 0) + 1);
  }
  if (!reach.size) return 0.0;
  let top = -Infinity;
  for (const rid of Array.from(reach.keys()).sort(cmpStr)) {
    const v = reach.get(rid);
    if (v > top) top = v;
  }
  return top / served.length;
}

/**
 * Build all six sub-scores from one metric view. Pure arithmetic; no I/O.
 *
 * @param {Object} view @param {Object} qstats @param {Object} size
 * @param {number|null} sharedSignatureShare
 * @param {boolean} weekendAvailable @param {string} weekendNote
 * @param {boolean} questionsAvailable
 * @param {string|null} [questionsDegrade] the B metrics' `DegradeCode` when unavailable
 * @returns {Object[]} `SubScore[]`
 */
function s3Subscores(view, qstats, size, sharedSignatureShare, weekendAvailable, weekendNote,
  questionsAvailable, questionsDegrade = null) {
  const hidingH = size.hidingPeriodMin / 60.0;
  const required = size.requiredHours;
  // `s3View` copies the whole metrics table onto every view, so the per-day
  // recomputation sees the run-level flag too.
  const assumed = Boolean(get(view, 'assumedSchedule'));

  const nZones = get(view, 'nZones');
  const reachShare = get(view, 'reachableZoneShare');
  const a = [
    s3Metric('A1', 'Distinct hiding zones', nullish(nZones), 'zones',
      nullish(nZones) === null ? null : ramp(Number(nZones), 15, 60), 8,
      'ramp', [15, 60], 'interp',
      'The greedy cover at the size\'s zone radius, not the raw stop count: adjacent '
      + 'bus poles share almost all of their circle. Monotone with a cap, because more '
      + 'zones is never worse for the game.',
      nullish(nZones) !== null),
    s3Metric('A2', 'Zones reachable inside the hiding period', nullish(reachShare), 'share',
      nullish(reachShare) === null ? null : ramp(Number(reachShare), 0.35, 0.85), 7,
      'ramp', [0.35, 0.85], 'interp',
      `Below 0.35 most of the printed map is decorative and the real map is much `
      + `smaller. The bound is the rulebook\'s own ${size.hidingPeriodMin}-minute `
      + `hiding period.`,
      nullish(reachShare) !== null),
    s3Metric('A3', 'Zones that share a top-question signature', nullish(sharedSignatureShare),
      'share',
      nullish(sharedSignatureShare) === null
        ? null : ramp(sharedSignatureShare, 0.30, 0.75),
      5, 'ramp', [0.30, 0.75], 'interp',
      'If the map\'s best few questions pin most zones uniquely, hiding is a formality.',
      nullish(sharedSignatureShare) !== null),
  ];

  const b = [
    s3Metric('B1', 'Share of the catalogue that is live', qstats.liveShare, 'share',
      qstats.liveShare === null ? null : ramp(qstats.liveShare, 0.35, 0.80),
      10, 'ramp', [0.35, 0.80], 'interp',
      `Working questions plus half of the barely-helps ones, over the ${num(qstats.total)} that `
      + `could be checked. Under a third live and the seekers are re-asking `
      + `questions at doubled cost while the hider farms cards.`,
      questionsAvailable && qstats.liveShare !== null, questionsDegrade),
    s3Metric('B2', 'Categories with two or more functional questions', qstats.categoryDepth,
      'share',
      qstats.categoryDepth === null ? null : ramp(qstats.categoryDepth, 0.50, 1.00),
      6, 'ramp', [0.50, 1.00], 'rulebook',
      `Out of ${num(size.categoryCount)} categories in a ${capWord(size.name)} game. `
      + `Two matters because Drained Brain bans three questions across different `
      + `categories and Spotty Memory forces a category on you.`,
      questionsAvailable && qstats.categoryDepth !== null, questionsDegrade),
    s3Metric('B3', 'Mean quality of the functional questions', qstats.meanQuality, '0–1',
      qstats.meanQuality === null ? null : ramp(qstats.meanQuality, 0.25, 0.65),
      5, 'ramp', [0.25, 0.65], 'interp',
      'A live question that splits the map 97/3 is technically alive and practically '
      + 'useless.',
      questionsAvailable && qstats.meanQuality !== null, questionsDegrade),
    s3Metric('B4', 'Randomize risk', qstats.randomizeRisk, 'share',
      qstats.randomizeRisk === null ? null : rramp(qstats.randomizeRisk, 0.10, 0.40),
      4, 'rramp', [0.10, 0.40], 'rulebook',
      'Randomize redraws within the same category, so the category-weighted share of '
      + 'wasted draws is exactly the chance the powerup hands the hider a free card. The '
      + 'rulebook permits a randomize onto a question that can never be answered.',
      questionsAvailable && qstats.randomizeRisk !== null, questionsDegrade),
  ];

  const headway = get(view, 'medianHeadwayMin');
  const t90 = get(view, 't90Min');
  const frequent = get(view, 'frequentShare');
  const traverse = (nullish(t90) === null || hidingH <= 0)
    ? null : Number(t90) / size.hidingPeriodMin;
  const c = [
    s3Metric('C1', 'Median per-stop headway', nullish(headway), 'min',
      nullish(headway) === null ? null : rramp(Number(headway), 10, 45), 8,
      'rramp', [10, 45], 'interp',
      'All routes combined, 06:00–22:00, medianed across served stops. Monotone on '
      + 'purpose: Tokyo and London are the rulebook\'s own showcase maps, so frequency '
      + 'is never the flaw.',
      nullish(headway) !== null),
    // On an assumed-schedule run T90 uses invented waits, so C2 is `interp`
    // ("Our call") rather than `feed`; the basis enum is not widened.
    s3Metric('C2', 'Crossing time (90th percentile) ÷ hiding period', traverse, 'ratio',
      traverse === null ? null : plateau(traverse, 0.40, 0.80, 2.50, 4.50), 7,
      'plateau', [0.40, 0.80, 2.50, 4.50], assumed ? 'interp' : 'feed',
      `Below 0.40 the map collapses. Every radar is yes and “far away” stops existing. `
      + `Above 4.50 the map is bigger than the game.`,
      traverse !== null),
    s3Metric('C3', 'Share of stops on a frequent route-direction', nullish(frequent), 'share',
      nullish(frequent) === null ? null : ramp(Number(frequent), 0.05, 0.50), 5,
      'ramp', [0.05, 0.50], 'interp',
      'A single route-direction at 15 minutes or better. The frequent network is what '
      + 'the seekers actually chase along.',
      nullish(frequent) !== null),
  ];

  const span = get(view, 'spanHours');
  const evening = get(view, 'eveningZoneShare');
  const fullDays = get(view, 'fullServiceDateShare');
  const spanRatio = (nullish(span) === null || required <= 0) ? null : Number(span) / required;
  // The rulebook states a size's length only as prose (GUIDE.md "Choosing Game
  // Size"), never as playing hours, so `requiredHours` is our reading of one
  // playing day and D1 is tagged `interp`, not `rulebook`.
  const stated = get(Object.freeze({
    small: 'lasts 4–8 hours', medium: 'lasts about 1 day', large: 'lasts 2 to 4 days',
  }), size.name);
  const d = [
    s3Metric('D1', 'Service span ÷ the size\'s playing hours', spanRatio, 'ratio',
      spanRatio === null ? null : ramp(spanRatio, 0.60, 1.00), 6,
      'ramp', [0.60, 1.00], 'interp',
      `The rulebook says a ${capWord(size.name)} game `
      + `${stated || 'runs to no stated number of hours'}; we read that as about `
      + `${num(required)} hours of play in a day. At 0.6 you end the round because the buses `
      + `stopped, not because someone was found.`,
      spanRatio !== null),
    s3Metric('D2', 'Zones still served at the end of the round', nullish(evening), 'share',
      nullish(evening) === null ? null : ramp(Number(evening), 0.30, 0.85), 5,
      'ramp', [0.30, 0.85], 'interp',
      'Zones with a departure after first departure plus the size\'s playing hours. '
      + 'This asks whether the whole map survives to the end, not just the single latest bus.',
      nullish(evening) !== null),
    s3Metric('D3', 'Dates running full service', nullish(fullDays), 'share',
      nullish(fullDays) === null ? null : ramp(Number(fullDays), 0.70, 1.00), 4,
      'ramp', [0.70, 1.00], 'interp',
      'Catches school-term-only, seasonal and holiday-riddled feeds, which look fine '
      + 'on a single representative day.',
      nullish(fullDays) !== null),
  ];

  const weekend = get(view, 'weekendRatio');
  const playable = get(view, 'playableDayWeight');
  const e = [
    s3Metric('E1', 'Weekend service ratio',
      !weekendAvailable ? 1.0 : nullish(weekend), 'ratio',
      !weekendAvailable
        ? 1.0
        : (nullish(weekend) === null ? null : ramp(Number(weekend), 0.15, 0.60)),
      5, 'ramp', [0.15, 0.60], 'interp',
      weekendNote || 'The quieter weekend day\'s trips over a weekday\'s. The game is '
        + 'overwhelmingly played on days off.',
      !weekendAvailable ? true : nullish(weekend) !== null),
    s3Metric('E2', 'Playable share of the calendar week', nullish(playable), 'share',
      nullish(playable) === null ? null : Math.min(1.0, Math.max(0.0, Number(playable))), 5,
      'ramp', [0.0, 1.0], 'interp',
      'One seventh per calendar weekday whose service keeps 60% of the best day\'s '
      + 'zones and 70% of the size\'s playing hours.',
      nullish(playable) !== null),
  ];

  const hub = get(view, 'hubDominance');
  const isolated = get(view, 'isolatedZoneShare');
  const multi = get(view, 'multiRouteStopShare');
  const f = [
    s3Metric('F1', 'Route share at the busiest stop', nullish(hub), 'share',
      nullish(hub) === null ? null : rramp(Number(hub), 0.25, 0.90), 5,
      'rramp', [0.25, 0.90], 'interp',
      'A strongly radial network means every hider journey is hub-out and seekers '
      + 'camping the hub see most of the system.',
      nullish(hub) !== null),
    s3Metric('F2', 'Isolated zones', nullish(isolated), 'share',
      nullish(isolated) === null ? null : rramp(Number(isolated), 0.15, 0.50), 3,
      'rramp', [0.15, 0.50], 'interp',
      'Zones whose nearest neighbour is more than two zone radii away. An isolated '
      + 'zone is pinned by a single radar.',
      nullish(isolated) !== null),
    s3Metric('F3', 'Stops with two or more routes', nullish(multi), 'share',
      nullish(multi) === null ? null : ramp(Number(multi), 0.10, 0.40), 2,
      'ramp', [0.10, 0.40], 'rulebook',
      'Drives the Transit Line question\'s discriminating power and whether Curse of '
      + 'the U-Turn has an escape hatch.',
      nullish(multi) !== null),
  ];

  // Applied after the rows are built so the drop list is one rule in one place,
  // and so it wins over E1's no-weekend-collapse full-marks path. The trace
  // still prints every dropped row with this reason.
  if (assumed) {
    for (const rows of [c, d, e]) {
      for (const m of rows) {
        if (!S3_ASSUMED_TIMETABLE_METRICS.includes(m.id)) continue;
        m.available = false;
        m.pointsTenths = 0;
        m.note = S3_ASSUMED_DROP_NOTE;
        m.degrade = 'assumed_schedule';
      }
    }
  }

  const blocks = [
    ['A', 'Zone supply', a, 200],
    ['B', 'Question health', b, 250],
    ['C', 'Mobility & tempo', c, 200],
    ['D', 'Round viability', d, 150],
    ['E', 'Schedule resilience', e, 100],
    ['F', 'Structural fairness', f, 100],
  ];
  const out = [];
  for (const [sid, name, rows, full] of blocks) {
    const available = rows.filter((m) => m.available);
    let availMax = 0;
    let earned = 0;
    for (const m of available) { availMax += m.maxTenths; earned += m.pointsTenths; }
    const missing = rows.filter((m) => !m.available).map((m) => m.id);
    if (availMax === 0) {
      out.push({
        id: sid, name, metrics: rows, earnedTenths: 0, maxTenths: full, partial: true, missing,
        lostTenths: 0,
      });
    } else {
      const scaled = Math.trunc(rhu(earned * full / availMax));
      out.push({
        id: sid,
        name,
        metrics: rows,
        earnedTenths: scaled,
        maxTenths: full,
        partial: missing.length > 0,
        missing,
        lostTenths: full - scaled,
      });
    }
  }
  return out;
}

/** Normalizes `undefined` to `null`. */
function nullish(v) { return (v === undefined || v === null) ? null : v; }

/**
 * The 100-point city rating: six sub-scores, 18 named metrics, all traceable.
 *
 *     A Zone supply 20 · B Question health 25 · C Mobility & tempo 20
 *     D Round viability 15 · E Schedule resilience 10 · F Structural fairness 10
 *
 * Every threshold is a ratio against a rulebook parameter or the feed itself;
 * there is no absolute size constant. Frequency is monotone and map collapse
 * lives entirely on the C2 plateau. Caps only lower the score. Above 40%
 * missing points no headline number is printed.
 *
 * @param {Object} metrics @param {Object[]} questions @param {Object[]} zones
 * @param {Object<string, Object>} zoneScores @param {Object} size @param {Object[]} days
 * @param {string|null} [selectedDayKey] the day `perDayDelta` is measured against
 * @returns {Object} a `Fitness`
 */
export function scoreFitness(metrics, questions, zones, zoneScores, size, days,
  selectedDayKey = null) {
  const qstats = s3QuestionStats(questions, size);
  // B is dropped whole when most of the catalogue is `unknown` (no map data);
  // the headline then says "computed from 75 of 100 points" (scoring.md §1.10.2).
  const questionsAvailable = qstats.total >= 6 && qstats.total >= 0.5 * size.catalogueSize;
  const questionsDegrade = questions.some((q) => q.degrade === 'osm_unavailable')
    ? 'osm_unavailable' : null;

  const n = zones.length;
  let shared = null;
  const zoneIds = sortedKeys(zoneScores);
  if (zoneIds.length && n) {
    let hit = 0;
    for (const zid of zoneIds) if (zoneScores[zid].survK > 1.0 / n) hit += 1;
    shared = hit / n;
  }

  const dowTypes = [];
  for (const k of sortedKeys(get(metrics, 'dowDayType') || {})) {
    const v = metrics.dowDayType[k];
    if (v) dowTypes.push(v);
  }
  const singleType = new Set(dowTypes).size <= 1 && dowTypes.length === 7;
  let weekendNote = '';
  if (singleType) {
    weekendNote = 'This feed distinguishes one service day type across the whole week, so no '
      + 'weekend collapse is possible and this metric scores full marks.';
  }

  const headView = s3View(metrics, null, size);
  const subs = s3Subscores(headView, qstats, size, shared, !singleType, weekendNote,
    questionsAvailable, questionsDegrade);

  let availableTenths = 0;
  let earnedTenths = 0;
  for (const s of subs) {
    if (s.metrics.some((m) => m.available)) {
      availableTenths += s.maxTenths;
      earnedTenths += s.earnedTenths;
    }
  }
  const availablePoints = availableTenths / 10.0;
  let raw = availablePoints <= 0 ? 0.0 : earnedTenths / 10.0 / availablePoints * 100.0;
  raw = rhu(raw, 1);

  // ── caps: they only ever lower, and each names itself ─────────────────────
  const caps = fitnessCaps(metrics, questions, zones, size, days).filter((row) => row.fired);
  const capOrder = caps.slice().sort((x, y) => (x.cap - y.cap) || cmpStr(x.id, y.id));
  let score = raw;
  let cappedBy = null;
  for (const row of capOrder) {
    if (score !== null && score > row.cap) {
      score = row.cap;
      cappedBy = row.id;
      break;
    }
  }

  if (availablePoints < FITNESS_MIN_AVAILABLE_POINTS) score = null;

  let band = 'insufficient data for an overall rating';
  if (score !== null) {
    for (const [threshold, name] of S3_BANDS) {
      if (score >= threshold) { band = name; break; }
    }
  }

  // ── the same arithmetic, once per service day, for the day switcher ───────
  const perDay = Object.create(null);
  for (const dayKey of sortedKeys(get(metrics, 'perDay') || {})) {
    const view = s3View(metrics, dayKey, size);
    const rows = s3Subscores(view, qstats, size, shared, !singleType, weekendNote,
      questionsAvailable, questionsDegrade);
    let availTenths = 0;
    let got = 0;
    for (const s of rows) {
      if (s.metrics.some((m) => m.available)) { availTenths += s.maxTenths; got += s.earnedTenths; }
    }
    const avail = availTenths / 10.0;
    let value = avail <= 0 ? 0.0 : rhu(got / 10.0 / avail * 100.0, 1);
    // No `break` here, deliberately: the per-day figure takes every fired cap
    // except CAP_SPAN, which is re-applied below from that day's own span.
    for (const row of capOrder) {
      if (row.id !== 'CAP_SPAN' && value > row.cap) value = row.cap;
    }
    const daySpan = Number(get(view, 'spanHours') || 0.0);
    if (daySpan < 4.0 && value > 25.0) value = 25.0;
    perDay[dayKey] = value;
  }

  const perDayDelta = Object.create(null);
  const selected = selectedDayKey === null ? undefined : get(perDay, selectedDayKey);
  if (selected !== undefined) {
    for (const dayKey of sortedKeys(perDay)) perDayDelta[dayKey] = rhu(perDay[dayKey] - selected, 1);
  }

  return {
    score,
    rawScore: raw,                      // raw_score
    cappedBy,                           // capped_by
    band,
    subscores: subs,
    availablePoints: rhu(availablePoints, 1),   // available_points
    perDay,                             // per_day
    perDayDelta,
  };
}

/**
 * Each guard rail's short label. One table, so a §08 interpretation row that affects a
 * cap names it with the same words as the trace's cap chips.
 */
const CAP_LABEL = Object.freeze({
  CAP_ZONES: `at least ${num(30)} zones`,
  CAP_CATEGORIES: `at least ${num(3)} live categories`,
  CAP_SPAN: `at least ${num(4)} h of service`,
  CAP_UNREACHABLE: `at least ${pct(0.15, 0)} reachable`,
  CAP_ONE_ROUTE: `no route reaches ${pct(0.90, 0)} of stops`,
});

/**
 * All five guard rails, fired or not, each with its explaining sentence, sorted by id.
 * `scoreFitness` consumes the fired rows; the renderer prints the whole list so a
 * cap that was not evaluated is visible. A cap can only lower a score.
 *
 * @param {Object} metrics @param {Object[]} questions @param {Object[]} zones
 * @param {Object} size @param {Object[]} days
 * @returns {Object[]} `FitnessCap[]`
 */
export function fitnessCaps(metrics, questions, zones, size, days) {
  const qstats = s3QuestionStats(questions, size);
  const view = s3View(metrics, null, size);
  const n = zones.length;
  const perDay = get(metrics, 'perDay') || {};
  const spans = sortedKeys(perDay).map((k) => Number(get(perDay[k] || {}, 'spanHours') || 0.0));
  const longest = spans.length ? Math.max(...spans) : null;
  const reach = nullish(get(view, 'reachableZoneShare'));
  const oneRoute = s3OneRouteShare(days);
  const evaluated = qstats.total >= 6 && qstats.total >= 0.5 * size.catalogueSize;

  const rows = [
    {
      id: 'CAP_ZONES',
      cap: 40.0,
      fired: Boolean(n && n < 30),
      evaluated: Boolean(n),
      label: CAP_LABEL.CAP_ZONES,
      why: n
        ? `${num(n)} distinct hiding zones, against the rulebook\'s own SMALL floor of 30 `
          + 'stations.'
        : 'No zones were built, so this could not be evaluated.',
    },
    {
      id: 'CAP_CATEGORIES',
      cap: 45.0,
      fired: evaluated && qstats.categoriesWithLive < 3,
      evaluated,
      label: CAP_LABEL.CAP_CATEGORIES,
      why: evaluated
        ? `${num(qstats.categoriesWithLive)} of ${num(size.categoryCount)} question `
          + 'categories have at least one functional question.'
        : 'Too few questions could be evaluated to judge category coverage; not evaluated.',
    },
    {
      id: 'CAP_SPAN',
      cap: 25.0,
      fired: longest !== null && longest < 4.0,
      evaluated: longest !== null,
      label: CAP_LABEL.CAP_SPAN,
      why: longest !== null
        ? `The longest service day spans ${num(longest || 0, 1)} hours, against the `
          + 'rulebook\'s shortest game of 4.'
        : 'No service day was measured; not evaluated.',
    },
    {
      id: 'CAP_UNREACHABLE',
      cap: 45.0,
      fired: reach !== null && Number(reach) < 0.15,
      evaluated: reach !== null,
      label: CAP_LABEL.CAP_UNREACHABLE,
      why: reach !== null
        ? `${pct(Number(reach))} of zones are reachable inside the hiding period from the `
          + 'start location.'
        : 'Reachability was not computed; not evaluated.',
    },
    {
      id: 'CAP_ONE_ROUTE',
      cap: 50.0,
      fired: oneRoute >= 0.90,
      evaluated: Boolean(days && days.length),
      label: CAP_LABEL.CAP_ONE_ROUTE,
      why: (days && days.length)
        ? `The single most widespread route reaches ${pct(oneRoute)} of served stops. `
          + 'Above 90% the map is one-dimensional and every question degenerates to '
          + 'position along the line.'
        : 'No service day was available; not evaluated.',
    },
  ];
  return rows.sort((x, y) => cmpStr(x.id, y.id));
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · HIDING-ZONE RATING
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Equal-area polar sample of a disc: 8 rings × 16 spokes = 128 points, used for the
 * share of a zone circle that falls outside the map border.
 */
const S3_DISC_SAMPLE = (() => {
  const out = [];
  for (let ring = 0; ring < 8; ring++) {
    for (let spoke = 0; spoke < 16; spoke++) {
      const r = Math.sqrt((ring + 0.5) / 8.0);
      out.push([r * Math.cos(2 * Math.PI * spoke / 16.0), r * Math.sin(2 * Math.PI * spoke / 16.0)]);
    }
  }
  return Object.freeze(out);
})();

/**
 * Share of the zone circle's area that lies outside the map border.
 */
function s3EdgeFraction(zone, bbox, radiusM, proj) {
  let outside = 0;
  for (const [ux, uy] of S3_DISC_SAMPLE) {
    const [lon, lat] = proj.lonlat(zone.x + ux * radiusM, zone.y + uy * radiusM);
    if (!bboxContains(bbox, lat, lon)) outside += 1;
  }
  return outside / S3_DISC_SAMPLE.length;
}

/**
 * Median gap between departures from anywhere inside the zone circle, 06:00–22:00.
 */
function s3ZoneHeadwayMin(zone, day, lo, hi) {
  const times = [];
  for (const sid of zone.stopIds) {
    const sd = get(day.stopDays, sid);
    if (sd === undefined || sd === null) continue;
    for (const t of sd.departures) if (t >= lo && t <= hi) times.push(t);
  }
  const uniq = Array.from(new Set(times)).sort((a, b) => a - b);
  if (uniq.length < 2) return null;
  const gaps = [];
  for (let i = 0; i + 1 < uniq.length; i++) gaps.push((uniq[i + 1] - uniq[i]) / 60.0);
  return quantile(gaps, 0.5);
}

/**
 * The latest departure from anywhere inside the zone circle.
 */
function s3ZoneLastArrivalS(zone, day) {
  let best = null;
  for (const sid of zone.stopIds) {
    const sd = get(day.stopDays, sid);
    if (sd === undefined || sd === null || sd.last === null || sd.last === undefined) continue;
    best = best === null ? sd.last : Math.max(best, sd.last);
  }
  return best;
}

/**
 * Other zones within `radiusM` of each zone, by an x-sweep.
 */
function s3NeighbourCount(zones, radiusM) {
  const n = zones.length;
  if (n < 2) return new Array(n).fill(0);
  const order = zones.map((_, i) => i).sort((i, j) => (zones[i].x - zones[j].x)
    || (zones[i].y - zones[j].y)
    || cmpStr(zones[i].zoneId, zones[j].zoneId));
  const xs = order.map((i) => zones[i].x);
  const ys = order.map((i) => zones[i].y);
  const out = new Array(n).fill(0);
  for (let pos = 0; pos < n; pos++) {
    const i = order[pos];
    let count = 0;
    for (const step of [1, -1]) {
      let j = pos + step;
      while (j >= 0 && j < n && Math.abs(xs[j] - xs[pos]) <= radiusM) {
        if (Math.hypot(xs[j] - xs[pos], ys[j] - ys[pos]) <= radiusM) count += 1;
        j += step;
      }
    }
    out[i] = count;
  }
  return out;
}

/**
 * Single-link clusters of candidate legal spots, at 100 m.
 */
function s3SpotClusters(spots, proj, linkM = 100.0) {
  const pts = spots.map((s) => proj.xy(Number(s.lat), Number(s.lon)));
  const n = pts.length;
  if (n === 0) return 0;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (start) => {
    let i = start;
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]) <= linkM) {
        const a = find(i);
        const b = find(j);
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  }
  const roots = new Set();
  for (let i = 0; i < n; i++) roots.add(find(i));
  return roots.size;
}

const S3_AXIS_OF = Object.freeze({
  IR: ['IR1', 'IR2', 'IR3'],
  R: ['R1', 'R2'],
  S: ['S1', 'S2', 'S3'],
  E: ['E1', 'E2', 'E3'],
  A: ['A1', 'A2', 'A3'],
  X: ['X1', 'X2', 'X3'],
});

/**
 * Score every zone on six axes, 100 points.
 *
 *     IR information resistance 30 · R reachability 15 · S redundancy & exit 15
 *     E endgame spots 15 · A amenities 15 · X exposure 10
 *
 * R1 and X3 deliberately pull in opposite directions: the hider travels with
 * certainty at the start, the seekers under uncertainty later.
 * Flags cap rather than override (`pinned` 45, `no_legal_spot` 40). `unreachable`
 * and `no_service` zones are excluded from the ranking but never dropped.
 * Side effect by design: fills `QuestionAudit.survMean` in place, since only this
 * function sees both the audit rows and the survival table.
 *
 * @param {Object[]} zones @param {Object[]} questions
 * @param {Object<string, Array<*>>} signatures @param {Object<string, number[]>} surv
 * @param {Object} geo @param {Object} day @param {Object} times
 * @param {Object<string, number>} back @param {Object} size @param {Object} metrics
 * @param {Projection|{lat0:number,lon0:number}} projLike
 * @returns {Object<string, Object>} zoneId → `ZoneScore`
 */
export function scoreZones(zones, questions, signatures, surv, geo, day, times, back, size,
  metrics, projLike) {
  const proj = Projection.from(projLike);
  const n = zones.length;
  /** @type {Object<string, Object>} */
  const out = Object.create(null);
  if (n === 0) return out;

  /** @type {Map<string, Object>} */
  const defs = new Map();
  for (const q of QUESTIONS) defs.set(q.id, q);
  /** @type {Map<string, Object>} */
  const audits = new Map();
  for (const q of questions) audits.set(q.id, q);
  const liveIds = sortedKeys(surv).filter((qid) => defs.has(qid) && surv[qid].length === n);

  // QuestionAudit.survMean — the funnel and the question table both print it.
  for (const qid of liveIds) {
    const row = audits.get(qid);
    if (row !== undefined) {
      // Summed as a sorted copy so the float accumulation order is fixed.
      const values = surv[qid].slice().sort((a, b) => a - b);
      let acc = 0.0;
      for (const v of values) acc += v;
      row.survMean = rhu(acc / n, 4);
    }
  }

  const k = getNum(S3_GREEDY_K, size.name, 4);
  const [order] = globalQuestionOrder(questions, signatures, zones, k);
  const survK = s3JointBlockShare(order, signatures, zones);
  const ref = s3ReferenceSeeker(zones);

  const hidingMin = Number(size.hidingPeriodMin);
  const radiusM = Number(size.zoneRadiusM);
  const t90 = Number(get(metrics, 't90Min') || 0.0);
  // Zone-score arm of the assumed-schedule drop; see `S3_ASSUMED_TIMETABLE_METRICS`.
  const assumed = Boolean(get(metrics, 'assumedSchedule'));
  const borderBbox = (geo.bbox && geo.bbox.length)
    ? geo.bbox : bboxOf(zones.map((z) => [z.lat, z.lon]));
  const neighbourRadius = (size.name === 'small' ? 0.5 : 1.0) * M_PER_MILE;
  const neighbours = s3NeighbourCount(zones, neighbourRadius);
  const neighbourLabel = miles(neighbourRadius);

  const firstDep = Number(get(metrics, 'firstDepartureS') || 0.0);
  const gameEndS = firstDep + size.requiredHours * 3600.0;

  // Computed once per zone rather than once per metric, avoiding redundant recomputation.
  const lastArrivalOf = zones.map((z) => s3ZoneLastArrivalS(z, day));
  const lastArrivals = lastArrivalOf.filter((a) => a !== null);
  const medianLast = lastArrivals.length ? quantile(lastArrivals, 0.5) : null;

  // HEADWAY_WINDOW resolved once rather than per zone.
  const hwLo = 6 * 3600;
  const hwHi = 22 * 3600;

  for (let index = 0; index < n; index++) {
    const zone = zones[index];
    const metricsRows = [];
    const flags = [];

    // ── IR · information resistance ──────────────────────────────────────
    const perQ = liveIds.map((qid) => [qid, surv[qid][index], defs.get(qid).keep])
      .sort((p, q) => (p[1] - q[1]) || cmpStr(p[0], q[0]));
    let pinWorst = 0.0;
    let weighted = 0.0;
    let weights = 0.0;
    for (const [, value, cost] of perQ) {
      pinWorst = Math.max(pinWorst, (1.0 - value) / cost);
      weighted += value / cost;
      weights += 1.0 / cost;
    }
    const meanSurv = weights ? weighted / weights : 1.0;
    const joint = index < survK.length ? survK[index] : 1.0;
    const haveIr = perQ.length > 0;

    metricsRows.push(s3Metric(
      'IR1', 'Zones sharing your answers to the map\'s best questions', joint, 'share',
      haveIr ? ramp(joint, 1.0 / n, 0.10) : null, 12, 'ramp', [1.0 / n, 0.10],
      'interp',
      `Full marks if at least 10% of the map still answers exactly like you after the `
      + `seekers\' best ${num(k)} questions. The floor is 1/${num(n)} — being the only one.`,
      haveIr,
    ));
    metricsRows.push(s3Metric(
      'IR2', 'Worst single question, per card it costs', pinWorst, '0–1',
      haveIr ? rramp(pinWorst, 0.50, 0.95) : null, 10, 'rramp', [0.50, 0.95],
      'interp',
      'At 0.95 one cheap question leaves 5% of the map: you are named. Divided by the cards '
      + 'the question pays you, so an expensive question that finds you counts for less.',
      haveIr,
    ));
    metricsRows.push(s3Metric(
      'IR3', 'Average anonymity across every live question', meanSurv, '0–1',
      haveIr ? ramp(meanSurv, 0.45, 0.78) : null, 8, 'ramp', [0.45, 0.78], 'interp',
      'Cost-weighted mean survival: general anonymity rather than the worst case. 0.5 is the '
      + 'coin-flip baseline every binary question achieves against a balanced map.',
      haveIr,
    ));

    const threats = [];
    for (const [qid, value] of perQ.slice(0, 3)) {
      const q = defs.get(qid);
      const [answerKey, wording] = s3Answer(q, signatures[qid], zones, index, ref);
      threats.push({
        questionId: qid,                                        // question_id
        label: audits.has(qid) ? audits.get(qid).label : q.label,
        surv: rhu(value, 4),
        answer: wording,
        zonesRemaining: Math.trunc(rhu(value * n)),             // zones_remaining
        answerKey,
      });
    }

    // ── R · reachability ─────────────────────────────────────────────────
    const arrival = get(times.arrivalS, zone.zoneId);
    const travelMin = (arrival === undefined || arrival === null)
      ? null : (arrival - times.departureS) / 60.0;
    const transfers = nullish(get(times.rounds, zone.zoneId));
    const travelFrac = travelMin === null ? null : travelMin / hidingMin;
    let r1Frac = null;
    if (travelFrac !== null) {
      r1Frac = travelFrac > 1.0 ? 0.0 : plateau(travelFrac, 0.10, 0.30, 0.85, 1.00);
    }
    metricsRows.push(s3Metric(
      'R1', 'Travel time from the start, ÷ the hiding period', travelFrac, 'ratio',
      r1Frac, 9, 'plateau', [0.10, 0.30, 0.85, 1.00], 'rulebook',
      `Above 1.0 you cannot legally be here: the hiding period is `
      + `${num(size.hidingPeriodMin)} minutes and wherever you are when it ends is your `
      + `zone. Below 0.10 you are still standing where the seekers start.`,
      travelMin !== null,
    ));
    let r2Frac = null;
    if (transfers !== null) r2Frac = transfers <= 1 ? 1.0 : (transfers === 2 ? 0.6 : 0.2);
    metricsRows.push(s3Metric(
      'R2', 'Transfers on the best journey', transfers, 'changes', r2Frac, 6,
      'table', [0, 1, 2, 3], 'interp',
      'Each change on an infrequent network risks the whole window; a missed connection is '
      + 'a whole headway.',
      transfers !== null,
    ));

    // ── S · service redundancy and exit ──────────────────────────────────
    const routes = zone.routeIds.length;
    const s1Frac = routes <= 1 ? 0.2 : (routes === 2 ? 0.6 : 1.0);
    metricsRows.push(s3Metric(
      'S1', 'Distinct routes inside the zone', routes, 'routes',
      routes ? s1Frac : null, 6, 'table', [1, 2, 3], 'rulebook',
      // Both clauses are hider-negative, hence 0.2 for one route. The U-Turn escape
      // hatch is the seekers' let-off, read the same way as F3 and audit.js's u_turn.
      'One route means the Transit Line matching question names you, and Curse of the U-Turn '
      + 'fizzles here: with no second form of transit at the station, the card\'s escape hatch '
      + 'is always open and the seekers stay on board.',
      routes > 0,
    ));
    const home = nullish(get(back, zone.zoneId));
    const exitMargin = home === null ? null : (home - gameEndS) / 60.0;
    metricsRows.push(s3Metric(
      'S2', 'Minutes of margin on the last ride home', exitMargin, 'min',
      exitMargin === null ? null : ramp(exitMargin, -60, 60), 5, 'ramp', [-60, 60],
      'interp',
      'The latest departure from here that still reaches the start location, against the end '
      + 'of a full round. You need to leave for the next round, and the Move powerup needs to '
      + 'mean something.',
      exitMargin !== null,
    ));
    // The one zone metric that is purely the timetable: on an assumed-schedule
    // run it is the assumed headway read back, so it is dropped like C1. S2 stays
    // (RAPTOR over real geometry, covered by `osm_synth_timetable`).
    const onward = s3ZoneHeadwayMin(zone, day, hwLo, hwHi);
    metricsRows.push(s3Metric(
      'S3', 'Median gap between departures from the zone', onward, 'min',
      (assumed || onward === null) ? null : rramp(onward, 10, 60), 4, 'rramp', [10, 60],
      'rulebook',
      assumed
        ? S3_ASSUMED_DROP_NOTE
        : `The Move powerup grants ${num(size.moveGrantMin)} minutes to establish a brand-new `
          + `zone; a 60-minute headway makes that unplayable from here.`,
      !assumed && onward !== null,
      assumed ? 'assumed_schedule' : null,
    ));

    // ── E · endgame spots ────────────────────────────────────────────────
    const spots = geo.available ? (get(geo.legalSpots, zone.zoneId) || []) : [];
    const osmReady = Boolean(geo.available
      && Object.prototype.hasOwnProperty.call(geo.zoneInventory, zone.zoneId));
    let spotWeight = 0.0;
    let enclosedCount = 0;
    for (const s of spots) {
      spotWeight += Number(s.weight || 0.0);
      if (s.enclosed) enclosedCount += 1;
    }
    const osmDegrade = geo.available ? null : 'osm_unavailable';
    const clusters = spots.length ? s3SpotClusters(spots, proj) : 0;
    const enclosedShare = spots.length ? enclosedCount / spots.length : 0.0;
    metricsRows.push(s3Metric(
      'E1', 'Candidate legal hiding spots', spotWeight, 'weighted count',
      osmReady ? ramp(spotWeight, 0, 12) : null, 8, 'ramp', [0, 12], 'interp',
      'Publicly accessible. The rulebook also requires a spot to be within 10 ft of a '
      + 'routable path; that test is not evaluated here, so every spot is marked '
      + 'Verify on site and features with restrictive opening hours count half, because '
      + 'OpenStreetMap does not know whether a plaza is locked at night.',
      osmReady,
      osmDegrade,
    ));
    metricsRows.push(s3Metric(
      'E2', 'Separate spot clusters', clusters, 'clusters',
      osmReady ? ramp(clusters, 1, 5) : null, 4, 'ramp', [1, 5], 'rulebook',
      'You may wander until the end game triggers, so separate clusters mean the seekers\' '
      + 'entry point does not decide your fate.',
      osmReady,
      osmDegrade,
    ));
    metricsRows.push(s3Metric(
      'E3', 'Spots enclosed by a park, plaza or campus', enclosedShare, 'share',
      osmReady ? ramp(enclosedShare, 0.10, 0.60) : null, 3, 'ramp', [0.10, 0.60],
      'interp',
      'A spot inside a polygon beats a lone point on a pavement.',
      osmReady,
      osmDegrade,
    ));

    // ── A · amenities ────────────────────────────────────────────────────
    const inv = geo.available ? (get(geo.zoneInventory, zone.zoneId) || {}) : {};
    const hits = geo.available ? (get(geo.zonePolygonHits, zone.zoneId) || {}) : {};
    let toilet = 0.0;
    if (getNum(inv, 'toilets') > 0) toilet = 1.0;
    else if (getNum(inv, 'toilets_wide') > 0) toilet = 0.5;
    if (getNum(inv, 'library') > 0 || get(hits, 'park') || getNum(inv, 'park') > 0) toilet += 1.0;
    metricsRows.push(s3Metric(
      'A1', 'A bathroom you can use', Math.min(1.0, toilet), '0–1',
      osmReady ? Math.min(1.0, toilet) : null, 6, 'ramp', [0, 1], 'rulebook',
      'The rulebook\'s strongest packing advice is to make sure there is a bathroom you can '
      + 'access. Mapped toilets score 1.0, one just outside the circle 0.5, and a library or '
      + 'park inside the circle adds 1.0.',
      osmReady,
      osmDegrade,
    ));
    let food = 0;
    for (const key of ['cafe', 'restaurant', 'fast_food', 'grocery']) food += getNum(inv, key);
    metricsRows.push(s3Metric(
      'A2', 'Food and water inside the circle', food, 'places',
      osmReady ? ramp(food, 0, 6) : null, 5, 'ramp', [0, 6], 'rulebook',
      'Cafés, restaurants, fast food and groceries. The rulebook tells you to identify these '
      + 'in your zone before the round starts.',
      osmReady,
      osmDegrade,
    ));
    const shelter = getNum(inv, 'shelter') * 1.5
      + Math.min(2.0, getNum(inv, 'bench') * 0.25)
      + (get(hits, 'park') ? 1.0 : 0.0);
    metricsRows.push(s3Metric(
      'A3', 'Shelter from the weather', shelter, 'score',
      osmReady ? ramp(shelter, 0, 5) : null, 4, 'ramp', [0, 5], 'interp',
      'Shelters count 1.5, benches 0.25 up to 2, a park polygon reaching the circle 1.0. '
      + 'Weather is a stated rulebook concern nothing here can forecast; shelter is the '
      + 'proxy.',
      osmReady,
      osmDegrade,
    ));

    // ── X · exposure ─────────────────────────────────────────────────────
    const edge = s3EdgeFraction(zone, borderBbox, radiusM, proj);
    metricsRows.push(s3Metric(
      'X1', 'Share of your circle outside the border', edge, 'share',
      rramp(edge, 0.0, 0.35), 4, 'rramp', [0.0, 0.35], 'interp',
      'An edge zone loses usable ground and is pinned by the border measuring questions.',
      true,
    ));
    metricsRows.push(s3Metric(
      'X2', `Other zones within ${neighbourLabel}`, neighbours[index], 'zones',
      ramp(neighbours[index], 0, 8), 3, 'ramp', [0, 8], 'interp',
      'The geometric, map-free version of information resistance: it still answers when no '
      + 'map data can be read at all, and it is what a radar measures.',
      true,
    ));
    const seekerFrac = (travelMin === null || t90 <= 0) ? null : travelMin / t90;
    // X3 is C2's zone-level twin; the same `interp` relabel applies on an assumed run.
    metricsRows.push(s3Metric(
      'X3', 'Seeker travel cost to reach you, ÷ crossing time', seekerFrac, 'ratio',
      seekerFrac === null ? null : ramp(seekerFrac, 0.20, 0.80), 3, 'ramp', [0.20, 0.80],
      assumed ? 'interp' : 'feed',
      'Measured on the same run as your own travel time, from the round-start location. The '
      + 'two pull in opposite directions on purpose: you travel here with certainty on the first bus, the '
      + 'seekers travel here later under uncertainty and often back through the hub.',
      seekerFrac !== null,
    ));

    // ── axes, caps and flags ─────────────────────────────────────────────
    /** @type {Map<string, Object>} */
    const byId = new Map();
    for (const m of metricsRows) byId.set(m.id, m);
    const axes = Object.create(null);
    const axisMax = Object.create(null);
    for (const axis of sortedKeys(S3_AXIS_OF)) {
      let earned = 0;
      let maxT = 0;
      for (const mid of S3_AXIS_OF[axis]) {
        const m = byId.get(mid);
        if (m === undefined || !m.available) continue;
        earned += m.pointsTenths;
        maxT += m.maxTenths;
      }
      axes[axis] = earned;
      axisMax[axis] = maxT;
    }
    let totalMax = 0;
    let totalEarned = 0;
    for (const axis of sortedKeys(axisMax)) totalMax += axisMax[axis];
    for (const axis of sortedKeys(axes)) totalEarned += axes[axis];
    let overall = totalMax ? Math.trunc(rhu(1000.0 * totalEarned / totalMax)) : 0;

    const zoneLast = lastArrivalOf[index];
    if (!zone.routeIds.length || zoneLast === null) flags.push('no_service');
    if (travelMin === null) flags.push('unreachable');
    else if (travelMin > hidingMin) flags.push('unreachable');
    let cheapPin = 0.0;
    for (const [, value, cost] of perQ) {
      if (cost === 1) cheapPin = Math.max(cheapPin, 1.0 - value);
    }
    if (cheapPin >= 0.95) flags.push('pinned');
    if (osmReady && spotWeight <= 0.0) flags.push('no_legal_spot');
    if (osmReady && toilet <= 0.0) flags.push('no_toilet');
    if (medianLast !== null && zoneLast !== null && zoneLast <= medianLast - 3600) {
      flags.push('strands_seekers');
    }
    if (edge > 0.25) flags.push('edge_zone');
    if (osmReady) {
      let thin = 0;
      for (const key of sortedKeys(inv)) if (key !== 'toilets_wide') thin += inv[key];
      if (thin < 10) flags.push('osm_thin');
    }

    let cappedBy = null;
    if (flags.includes('pinned') && overall > 450) { overall = 450; cappedBy = 'pinned'; }
    if (flags.includes('no_legal_spot') && overall > 400) {
      overall = 400;
      cappedBy = 'no_legal_spot';
    }

    const excluded = flags.includes('unreachable') || flags.includes('no_service');
    let reason = '';
    if (flags.includes('no_service')) {
      reason = 'No departures from this zone on the selected service day.';
    } else if (flags.includes('unreachable')) {
      reason = `Not reachable from the start location inside the `
        + `${num(size.hidingPeriodMin)}-minute hiding period`
        + (travelMin !== null ? ` (${mins(travelMin)}).` : ' — no journey found at all.');
    }

    out[zone.zoneId] = {
      zoneId: zone.zoneId,
      overallTenths: overall,                 // overall_tenths
      cappedBy,                               // capped_by
      axes,
      axisMax,                                // axis_max
      metrics: metricsRows,
      flags: Array.from(new Set(flags)).sort(cmpStr),
      threats,
      survK: rhu(joint, 4),                   // surv_k
      pinWorst: rhu(pinWorst, 4),             // pin_worst
      meanSurv: rhu(meanSurv, 4),             // mean_surv
      excluded,
      excludeReason: reason,                  // exclude_reason
    };
  }
  return out;
}

/**
 * Rank key `(−overallTenths, −IR, −R, zoneId)`. Excluded zones are left out of the
 * ranking but stay in `zoneScores` so the page can list them separately.
 *
 * @param {Object<string, Object>} zoneScores @returns {string[]}
 */
export function rankZones(zoneScores) {
  const live = sortedKeys(zoneScores).filter((z) => !zoneScores[z].excluded);
  return live.sort((a, b) => (zoneScores[b].overallTenths - zoneScores[a].overallTenths)
    || (getNum(zoneScores[b].axes, 'IR') - getNum(zoneScores[a].axes, 'IR'))
    || (getNum(zoneScores[b].axes, 'R') - getNum(zoneScores[a].axes, 'R'))
    || cmpStr(a, b));
}

/**
 * Choose the diversified dossier set by deterministic maximal marginal relevance:
 * walk the ranked list, accept a zone at least `8 × zoneRadius` from every accepted
 * zone or ≥5 points better than the nearest one, target `min(12, max(6, round(n / 25)))`,
 * then append the top zone on each axis so an axis winner appears even if it ranks low overall.
 *
 * @param {string[]} ranked @param {Object<string, Object>} zoneScores
 * @param {Object<string, Object>} zones zoneId → `Zone`
 * @param {number} radiusM
 * @returns {string[]}
 */
export function selectDossiers(ranked, zoneScores, zones, radiusM) {
  const n = ranked.length;
  if (n === 0) return [];
  const target = Math.min(12, Math.max(6, Math.trunc(rhu(n / 25.0))));
  if (n <= 12) return ranked.slice();

  const separation = 8.0 * radiusM;
  const accepted = [];
  for (const zid of ranked) {
    const z = get(zones, zid);
    if (z === undefined || z === null) continue;
    if (!accepted.length) { accepted.push(zid); continue; }
    let nearest = accepted[0];
    let nearestD = Infinity;
    for (const other of accepted) {
      const oz = get(zones, other);
      if (oz === undefined || oz === null) continue;
      const dd = Math.hypot(z.x - oz.x, z.y - oz.y);
      if (dd < nearestD) { nearestD = dd; nearest = other; }
    }
    const better = zoneScores[zid].overallTenths >= zoneScores[nearest].overallTenths + 50;
    if (nearestD >= separation || better) accepted.push(zid);
    if (accepted.length >= target) break;
  }

  for (const axis of ['IR', 'R', 'S', 'E', 'A', 'X']) {
    const winner = ranked.slice().sort((a, b) => (getNum(zoneScores[b].axes, axis)
      - getNum(zoneScores[a].axes, axis))
      || (zoneScores[b].overallTenths - zoneScores[a].overallTenths)
      || cmpStr(a, b))[0];
    if (!accepted.includes(winner)) accepted.push(winner);
  }
  return accepted;
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · FINDINGS, HOUSE RULES, PROVENANCE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Mitigations keyed by metric id. A minus with a mitigation becomes a `concern`
 * (something you can play around); a minus without one stays a `minus`.
 */
const S3_MITIGATION = Object.freeze({
  A2: 'Move the start location to a stop nearer the middle of the network, or play the next '
    + 'size down so the hiding period matches the map.',
  B1: 'Brief everyone on the wasted draws before the round starts, so nobody spends a card '
    + 'buying a null.',
  B4: 'Consider removing Randomize from the deck, or agreeing that a randomize onto a '
    + 'question that can\'t be answered here is rerolled.',
  C1: 'Agree that the seekers may check the live timetable at any time; on this map the wait '
    + 'is the game.',
  C2: 'Shrink the border, or step the game size up one so the hiding period matches how long '
    + 'crossing this map takes.',
  D1: 'Set an explicit end-of-game timer rather than playing until the buses stop.',
  D2: 'End the round earlier than the size\'s nominal length, or move the start time earlier.',
  D3: 'Check the date you are playing against the feed\'s own calendar: this feed has days that '
    + 'run materially less service.',
  E1: 'Play on a weekday or Saturday rather than a Sunday.',
  E2: 'Fix the day of the week before anyone plans anything else.',
  F1: 'Ban camping the hub, or make the hub a neutral zone the seekers may not linger in.',
  F2: 'Consider trimming the outermost isolated zones out of the map.',
  F3: 'Expect Curse of the U-Turn to fizzle and Transit Line to almost always answer no. Brief both.',
});

/**
 * One factual sentence about a metric, in that metric's own units. Where the page
 * already prints the metric's value right above the sentence (A3, B3, B4, C3, D2, F1,
 * F2, F3), the sentence defines the metric instead of restating the figure.
 */
function s3FindingDetail(metric, metrics, questions) {
  const mid = metric.id;
  const raw = metric.raw;
  const r = raw || 0;
  if (mid === 'A1') {
    return `${num(r)} distinct hiding zones at the size\'s zone radius, from `
      + `${num(get(metrics, 'servedStops') || 0)} served stops.`;
  }
  if (mid === 'A2') {
    return `${num(get(metrics, 'reachWithinHidingPeriod') || 0)} of `
      + `${num(get(metrics, 'servedStops') || 0)} served stops are inside the hiding `
      + 'period from the start location.';
  }
  if (mid === 'A3') {
    return 'Zones whose answers to the map’s best questions match at least one other zone’s.';
  }
  if (mid === 'B1') {
    const dead = questions.filter((q) => q.status === 'dead' || q.status === 'degenerate');
    return `${num(dead.length)} of ${num(questions.length)} questions in this size\'s catalogue `
      + 'can\'t be answered here or always give the same answer.';
  }
  if (mid === 'B2') {
    return `${pct(r)} of the size\'s question categories have two or more functional questions.`;
  }
  if (mid === 'B3') return 'Average quality of the functional questions, on a 0–1 scale.';
  if (mid === 'B4') return 'How often a Randomize redraw lands on a wasted draw.';
  if (mid === 'C1') {
    return `The median served stop sees a bus every ${mins(r)} between 06:00 and 22:00, `
      + 'counting every route together.';
  }
  if (mid === 'C2') {
    return `Crossing the network takes ${mins(get(metrics, 't90Min') || 0, 1)} at the 90th `
      + `percentile, which is ${num(r, 2)} hiding periods.`;
  }
  if (mid === 'C3') return 'Served stops with at least one route-direction every 15 minutes or better.';
  if (mid === 'D1') {
    return `Service spans ${num(get(metrics, 'spanHours') || 0, 1)} hours, from `
      + `${hhmm(get(metrics, 'firstDepartureS') || 0)} to `
      + `${hhmm(get(metrics, 'lastDepartureS') || 0)}.`;
  }
  if (mid === 'D2') return 'Zones with a departure left at the end of a full round.';
  if (mid === 'D3') {
    return `${pct(r)} of the dates in the feed\'s validity window run full service; `
      + `${num((get(metrics, 'noServiceDates') || []).length)} have no service at all.`;
  }
  if (mid === 'E1') {
    const sat = nullish(get(metrics, 'satTripRatio'));
    const sun = nullish(get(metrics, 'sunTripRatio'));
    const parts = [];
    if (sat !== null) parts.push(`Saturday runs ${pct(sat)} of a weekday\'s trips`);
    if (sun !== null) parts.push(`Sunday runs ${pct(sun)}`);
    return parts.length ? `${parts.join('; ')}.` : `Weekend ratio ${num(r, 2)}.`;
  }
  if (mid === 'E2') {
    return `About ${num(r * 7, 1)} of the 7 calendar days are fully playable.`;
  }
  if (mid === 'F1') {
    const shape = shapeWord(get(metrics, 'networkShape'));
    return shape
      ? `Share of all routes calling at the busiest stop; the network is ${shape}.`
      : 'Share of all routes calling at the busiest stop.';
  }
  if (mid === 'F2') return 'Zones with no other zone within two zone radii.';
  if (mid === 'F3') return 'Served stops where a second route calls.';
  return `${metric.name}: ${num(r, 3)} ${metric.unit}.`;
}

/**
 * The service day a finding is really about, or null.
 */
function s3DaySensitive(metricId, metrics) {
  if (!['E1', 'E2', 'C1', 'C3', 'D1', 'D2'].includes(metricId)) return null;
  const sat = nullish(get(metrics, 'satTripRatio'));
  const sun = nullish(get(metrics, 'sunTripRatio'));
  if (sun !== null && (sat === null || sun <= sat)) return nullish(get(metrics, 'sundayDayKey'));
  if (sat !== null) return nullish(get(metrics, 'saturdayDayKey'));
  return null;
}

/**
 * Emit the findings quadrants from threshold crossings. A metric earning `< 0.35`
 * of its maximum is a *minus* (a *concern* if `S3_MITIGATION` has its id); `> 0.85`
 * is a *plus*. Sorted by `(quadrant, −severity, metricId)`. The *benefit* quadrant
 * has no computable source here and is dropped rather than invented.
 *
 * @param {Object} fitness @param {Object} metrics @param {Object[]} questions
 * @returns {Object[]} `Finding[]`
 */
export function deriveFindings(fitness, metrics, questions) {
  const rank = { high: 2, medium: 1, low: 0 };
  const rows = [];
  if (!fitness || !fitness.subscores) return rows;
  const subs = fitness.subscores.slice().sort((a, b) => cmpStr(a.id, b.id));
  for (const sub of subs) {
    const ms = sub.metrics.slice().sort((a, b) => cmpStr(a.id, b.id));
    for (const metric of ms) {
      if (!metric.available || metric.maxTenths <= 0) continue;
      const frac = metric.pointsTenths / metric.maxTenths;
      if (frac >= FINDING_MINUS_BELOW && frac <= FINDING_PLUS_ABOVE) continue;
      let mitigation = nullish(get(S3_MITIGATION, metric.id));
      let quadrant;
      let severity;
      let title;
      if (frac < FINDING_MINUS_BELOW) {
        quadrant = mitigation ? 'concern' : 'minus';
        severity = frac < 0.15 ? 'high' : (frac < 0.25 ? 'medium' : 'low');
        title = `${metric.name} scores ${num(metric.pointsTenths / 10.0, 1)} of `
          + `${num(metric.maxTenths / 10.0, 1)}`;
      } else {
        quadrant = 'plus';
        mitigation = null;
        severity = frac >= 0.98 ? 'high' : (frac >= 0.92 ? 'medium' : 'low');
        title = `${metric.name} is a strength here`;
      }
      rows.push({
        quadrant,
        severity,
        metricId: metric.id,                                    // metric_id
        title,
        detail: s3FindingDetail(metric, metrics, questions),
        mitigation,
        daySensitive: s3DaySensitive(metric.id, metrics),       // day_sensitive
      });
    }
  }
  rows.sort((a, b) => cmpStr(a.quadrant, b.quadrant)
    || (rank[b.severity] - rank[a.severity])
    || cmpStr(a.metricId, b.metricId));
  return rows;
}

/** The findings a fired house rule answers, keyed by rule id. */
const REC_METRIC_IDS = Object.freeze({
  play_day: Object.freeze(['E1']),
  brief_dead_questions: Object.freeze(['B1']),
  check_timetable: Object.freeze(['C1']),
  end_timer: Object.freeze(['D1']),
  reachability_brief: Object.freeze(['A2']),
});

/** A curse's name as a house rule lists it: without the "Curse of (the)" prefix. */
function shortCurseName(name) {
  return String(name).replace(/^Curse of (the )?/, '');
}

/** Expansion Pack Vol. 1 curse ids that do nothing with a single seeker (catalogue data). */
const VOL1_TWO_SEEKER_IDS = Object.freeze(
  EXPANSION_CURSES.filter((c) => c.minSeekers === 2).map((c) => c.id),
);

/**
 * `vol1_unsettled_cards`' one sentence per card, keyed by curse id. Each says what is
 * unclear about the cost and quotes none of it.
 */
const VOL1_UNSETTLED_SENTENCE = Object.freeze({
  express_route: 'This page\'s sources disagree on what Express Route costs above a Small '
    + 'game, so go by your own card.',
  five_minute_king: '5-Minute King\'s cost names five-minute time bonuses without saying what '
    + 'that means outside a Large game.',
  untethered_spirit: 'Untethered Spirit\'s cost is transcribed without an explanation.',
});

/** One always-visible chip on a house rule; `text` is already formatted. */
function fact(text, icon, variant = 'neutral', fill = null) {
  return { text, icon, variant, fill };
}

/**
 * Fire the house rules whose preconditions hold, in fixed priority order.
 * `safety_exclusions` always fires: the rulebook refuses to automate that polygon.
 *
 * @param {Object} reportParts `{metrics, fitness, size, hub, border, curses, questions, feed,
 *   expansionVol1}`. With `expansionVol1` falsy or absent every rule is the base game's.
 * @returns {Object[]} `Recommendation[]`
 */
export function deriveRecommendations(reportParts) {
  const metrics = get(reportParts, 'metrics') || {};
  const fitness = nullish(get(reportParts, 'fitness'));
  const size = reportParts.size;
  const hub = nullish(get(reportParts, 'hub'));
  const border = nullish(get(reportParts, 'border'));
  const curses = get(reportParts, 'curses') || [];
  const questions = get(reportParts, 'questions') || [];
  const feed = nullish(get(reportParts, 'feed'));
  // Expansion Pack Vol. 1: every ON-only rule and ON variant below is gated on this.
  const vol1 = Boolean(get(reportParts, 'expansionVol1'));

  const perDay = get(metrics, 'perDay') || {};
  const bestKey = get(metrics, 'bestDay') || '';
  const bestLabel = get(get(perDay, bestKey) || {}, 'dayLabel') || bestKey || 'the busiest day';
  // On an assumed-schedule run a rule quoting a time or headway quotes the
  // synthesized timetable, so such rules either say so or stand down.
  const assumed = Boolean(get(metrics, 'assumedSchedule'));
  const out = [];

  /** The page's split of a rule: `lead`/`detail` are an `Explain`; `text` stays whole. */
  const add = (rid, priority, text, evidence, required = false, parts = {}) => {
    const items = parts.items || [];
    out.push({
      id: rid,
      priority,
      required,
      text,
      evidence,
      explain: { lead: parts.lead || '', detail: parts.detail || '' },
      icon: parts.icon || '',
      facts: parts.facts || [],
      basis: parts.basis || 'feed',
      items,
      itemsMore: Math.max(0, items.length - 5),
      metricIds: get(REC_METRIC_IDS, rid) || [],
      degrade: parts.degrade || null,
    });
  };

  // 1 · which day
  // E1 is on the assumed-run drop list, so an assumed run falls through to the
  // else branch, which quotes no schedule judgement.
  const weekend = nullish(get(metrics, 'weekendRatio'));
  if (!assumed && weekend !== null && Number(weekend) < 0.60) {
    add('play_day', 10,
      `Play on ${bestLabel}. Service on the quieter weekend day drops to `
      + `${pct(Number(weekend))} of a weekday\'s trips, and every question that depends on `
      + 'being able to move gets worse with it.',
      `E1 weekend_ratio = ${num(Number(weekend), 2)}`, Number(weekend) < 0.35, {
        lead: `Play on ${bestLabel}`,
        detail: 'Every question that depends on being able to move gets worse on the quieter '
          + 'weekend day.',
        icon: 'calendar-day',
        basis: 'feed',
        facts: [fact(`weekend ${pct(Number(weekend))} of weekday trips`, 'calendar-minus',
          'warning')],
      });
  } else {
    add('play_day', 10,
      `Any day works here, but ${bestLabel} carries the most service and is the day every `
      + 'number on this page is computed for.',
      `best day = ${bestKey}`, false, {
        lead: `Any day works; prefer ${bestLabel}`,
        detail: 'It carries the most service and is the day every number on this page is '
          + 'computed for.',
        icon: 'calendar-day',
        basis: 'feed',
      });
  }

  // 2 · where the round starts
  if (hub !== null && hub.dominant) {
    add('start_at_hub', 20,
      `Start every round at ${hub.name}. It touches ${pct(hub.routeShare)} of the network\'s `
      + 'routes, so it is the only place from which the whole map is reachable inside the '
      + 'hiding period — and it is where the seekers will start anyway.',
      `F1 hub_dominance = ${num(hub.routeShare, 3)}, network shape `
      + `${get(metrics, 'networkShape')}`, false, {
        lead: `Start at ${hub.name}`,
        detail: 'It is the only place from which the whole map is reachable inside the hiding '
          + 'period, and it is where the seekers will start anyway.',
        icon: 'star',
        basis: 'feed',
        facts: [fact(`${pct(hub.routeShare)} of routes`, 'star')],
      });
  } else if (hub !== null) {
    const top = hub.alternatives.slice(0, 3);
    const alts = top.map(([, name]) => name).join(', ');
    add('start_at_hub', 20,
      `This network has no dominant hub, so agree a start station before you begin. The `
      + `three busiest are ${hub.name}${alts ? `, ${alts}` : ''}.`,
      `network shape ${get(metrics, 'networkShape')}`, false, {
        lead: 'Pick a start station together',
        detail: 'This network has no dominant hub; these are its busiest stations.',
        icon: 'star',
        basis: 'feed',
        items: [{ id: String(hub.stopId), label: hub.name }]
          .concat(top.map(([sid, name]) => ({ id: String(sid), label: name }))),
      });
  }

  // 3 · the border
  if (border !== null) {
    // The coordinates live on the map only; the renderer appends them to the copied
    // checklist. The evidence line must follow `Border.derivation` (CONTRACT §(b)):
    // a reader-supplied box has `padM` 0 and was not padded.
    const derivation = get(border, 'derivation');
    const borderBasis = derivation === 'option_fallback'
      ? 'border set on the landing map but not applied — it kept under half the served '
        + 'stops, so every count is measured over the whole network'
      : derivation === 'option'
        ? 'border set on the landing map, unpadded — a zone centred near an edge may '
          + 'extend past it'
        : `border padded by ${num(border.padM)} m — one hiding-zone radius, so every legal `
          + 'zone lies wholly inside';
    // The padding itself is shown on the map card, in the reader's unit; the worker
    // cannot pick that unit, so only a reader-supplied box gets a chip here.
    const derivedFact = (derivation === 'option' || derivation === 'option_fallback')
      ? fact('your box, unpadded', 'draw-polygon')
      : null;
    add('use_borders', 30,
      'Use exactly the border printed under the map, and copy the GeoJSON rather than '
      + 'redrawing it. The rulebook is emphatic that every player must be using the same '
      + 'set of borders, and on this map the border decides which questions work at all.',
      borderBasis, true, {
        lead: 'Use exactly this border',
        detail: 'Copy the GeoJSON rather than redrawing it. The rulebook is emphatic that every '
          + 'player must be using the same set of borders, and on this map the border decides '
          + 'which questions work at all.',
        icon: 'draw-polygon',
        basis: 'interp',
        facts: derivedFact ? [derivedFact] : [],
        degrade: derivation === 'option_fallback' ? 'border_not_applied' : null,
      });
  }

  // 4 · is this a transit game at all
  if (fitness !== null && fitness.score !== null && fitness.score < 35.0) {
    add('consider_variant', 34,
      `This system rates ${num(fitness.score, 1)} out of 100 — ${fitness.band.toLowerCase()}. `
      + 'Before you house-rule around it, read the rulebook\'s cars or on-foot variant: a '
      + 'map that is just borders and street termini beats a broken transit game.',
      `fitness ${num(fitness.score, 1)} / 100, band “${fitness.band}”`, true, {
        lead: 'Read the cars or on-foot variant first',
        detail: 'A map that is just borders and street termini beats a broken transit game.',
        icon: 'person-running',
        basis: 'interp',
      });
  }

  // 5 · does the inferred size actually fit
  const implied = get(metrics, 'impliedSize');
  if (implied && implied !== size.name) {
    add('resize_map', 35,
      `The map\'s own numbers point at a ${capWord(implied)} game while the parameters in use `
      + `are ${capWord(size.name)}. Either shrink the border or switch size — the hiding period `
      + 'and the zone radius are what make distance mean something.',
      `axes imply ${implied}, running as ${size.name}`, false, {
        lead: 'Shrink the border or switch size',
        detail: 'The hiding period and the zone radius are what make distance mean something.',
        icon: 'ruler-combined',
        basis: 'interp',
        facts: [
          fact(`map says ${capWord(implied)}`, 'ruler-combined', 'warning'),
          fact(`playing ${capWord(size.name)}`, 'gamepad'),
        ],
      });
  }

  // 6 · the dead list
  const dead = questions.filter((q) => q.status === 'dead' || q.status === 'degenerate');
  if (dead.length) {
    const deadSorted = dead.slice().sort((a, b) => cmpStr(a.id, b.id));
    const sample = deadSorted.slice(0, 5).map((q) => q.label).join(', ');
    add('brief_dead_questions', 40,
      `Read out the wasted draws before the first round. ${num(dead.length)} questions `
      + `can't be answered here or always give the same answer: ${sample}${dead.length > 5 ? '…' : '.'}`,
      `B1: ${num(dead.length)} wasted draws`,
      dead.length > questions.length / 3, {
        lead: 'Read out the wasted draws',
        detail: 'Read it out before the first round. Each of these either can’t be answered '
          + 'here or always gives the same answer.',
        icon: 'list-check',
        basis: 'feed',
        facts: [fact(`${num(dead.length)} wasted draws`, 'circle-xmark', 'danger')],
        items: deadSorted.map((q) => ({ id: q.id, label: q.label })),
      });
  }

  // 7 · the deck
  const removals = curses.filter((c) => c.action === 'remove');
  if (removals.length) {
    const removalsSorted = removals.slice().sort((a, b) => cmpStr(a.id, b.id));
    const names = s3Join(removalsSorted.map((c) => c.name));
    add('remove_curses', 45,
      `Take ${num(removals.length)} curse${removals.length !== 1 ? 's' : ''} out of the deck `
      + `before you shuffle: ${names}. Each one is either uncastable here or explicitly `
      + 'removed by the rulebook.',
      'Curse deck audit, tiers 1 and 2', true, {
        lead: 'Remove before you shuffle',
        icon: 'ban',
        basis: 'feed',
        items: removalsSorted.map((c) => ({ id: c.id, label: c.name })),
      });
  }
  // Only the two spending curses trigger this rule: `u_turn` also carries
  // 'player-choice' on an assumed-schedule run and must not switch it on.
  const choices = curses.filter((c) => c.action === 'player-choice'
    && (c.id === 'egg_partner' || c.id === 'impressionable_consumer'));
  // Vol. 1 curses that cost money and are still in the deck, read off the audit rows'
  // `spending` flag (never an id list). Empty when the flag is off or its audit failed.
  const packSpending = vol1
    ? curses.filter((c) => c.pack === 'vol1' && c.spending === true && c.action !== 'remove')
      .sort((a, b) => cmpStr(a.id, b.id))
    : [];
  if (packSpending.length) {
    const names = s3Join(packSpending.map((c) => shortCurseName(c.name)));
    add('no_spending_toggle', 46,
      'Decide as a group whether anyone has to spend money during the game. Egg Partner, '
      + 'Impressionable Consumer and Lemon Phylactery all require a purchase; the rulebook '
      + 'flags the first two and is silent about the third, which is an inconsistency. From '
      + `Expansion Pack Vol. 1, ${names}`
      + `${packSpending.length === 1 ? ' also costs money' : ' also cost money'}, and the pack `
      + 'does not say so. Treat them all as one switch.',
      'rules.md ambiguity spending_curse_inconsistency; Expansion Pack Vol. 1 curses marked '
      + 'spending (our call, interpretation vol1_spending_curses)', false, {
        lead: 'Agree whether anyone spends money',
        detail: 'The three base curses require a purchase; the rulebook flags the first two '
          + 'and is silent about the third. The expansion curses listed cost postage or a unit '
          + 'of cash given away, and the pack flags neither. Treat them all as one switch.',
        icon: 'coins',
        basis: 'interp',
        items: [
          { id: 'egg_partner', label: 'Egg Partner' },
          { id: 'impressionable_consumer', label: 'Impressionable Consumer' },
          { id: 'lemon_phylactery', label: 'Lemon Phylactery' },
        ].concat(packSpending.map((c) => ({ id: c.id, label: shortCurseName(c.name) }))),
      });
  } else if (choices.length) {
    add('no_spending_toggle', 46,
      'Decide as a group whether anyone has to spend money during the game. Egg Partner, '
      + 'Impressionable Consumer and Lemon Phylactery all require a purchase; the rulebook '
      + 'flags the first two and is silent about the third, which is an inconsistency. Treat '
      + 'them as one switch.',
      'rules.md ambiguity spending_curse_inconsistency', false, {
        lead: 'Agree whether anyone spends money',
        detail: 'All three require a purchase; the rulebook flags the first two and is silent '
          + 'about the third. Treat them as one switch.',
        icon: 'coins',
        basis: 'interp',
        items: [
          { id: 'egg_partner', label: 'Egg Partner' },
          { id: 'impressionable_consumer', label: 'Impressionable Consumer' },
          { id: 'lemon_phylactery', label: 'Lemon Phylactery' },
        ],
      });
  }

  // 7b · Expansion Pack Vol. 1's deck (ON only)
  if (vol1) {
    // The page cannot see the player count, so this is conditional advice, never a removal.
    const twoSeeker = curses.filter((c) => c.pack === 'vol1'
      && VOL1_TWO_SEEKER_IDS.includes(c.id) && c.action !== 'remove')
      .sort((a, b) => cmpStr(a.id, b.id));
    if (twoSeeker.length) {
      const n = twoSeeker.length;
      const names = s3Join(twoSeeker.map((c) => shortCurseName(c.name)));
      add('vol1_two_seekers', 47,
        `With only one seeker, set ${num(n)} Expansion Pack Vol. 1 curse${n !== 1 ? 's' : ''} `
        + `aside: ${names}. Each needs at least ${num(2)} seekers to do anything.`
        + (twoSeeker.some((c) => c.id === 'passenger_princess')
          ? ' The pack\'s rules say so for Passenger Princess; for the rest it is our reading '
            + 'of what the card asks.'
          : ' That is our reading of what each card asks.')
        + ' This page cannot see how many people are playing, so it leaves them in.',
        'Expansion Pack Vol. 1 reference rules (Passenger Princess); interpretation '
        + 'vol1_two_seekers_reading', false, {
          lead: 'Set these aside with one seeker',
          detail: `Each needs at least ${num(2)} seekers. They are never removed by this page, `
            + 'because player count is not a property of the map.',
          icon: 'users',
          basis: 'interp',
          facts: [fact(`${num(n)} need ${num(2)}+ seekers`, 'users')],
          items: twoSeeker.map((c) => ({ id: c.id, label: shortCurseName(c.name) })),
        });
    }

    // Every number is EXPANSION_DECK's; nothing is added or divided here.
    const deck = EXPANSION_DECK;
    const twins = deck.twinCurseIds.length;
    add('vol1_deck_mix', 48,
      `Agree how to build the deck before you shuffle. All ${num(deck.added.total)} Expansion `
      + `Pack Vol. 1 cards on top of the ${num(deck.base.total)}-card base deck make `
      + `${num(deck.pool.total)} cards, ${num(deck.pool.curse)} of them curses before any `
      + `removals: ${pct(deck.poolCurseShare, 0)} of the deck, against the `
      + `${pct(deck.rulebookShare.curse, 0)} the rulebook suggests. The pack gives no mixing `
      + 'procedure, so play the full pool or trim it toward the rulebook\'s mix together. '
      + `${num(twins)} of its curses come as a mile card and a kilometre card; shuffle in only `
      + 'one version of each, the one in your units.',
      `EXPANSION_DECK: base ${num(deck.base.total)}, added ${num(deck.added.total)} (community `
      + 'inventories); HIDING.md, Customizing Your Deck; interpretation vol1_full_pool', false, {
        lead: 'Agree how to build the deck',
        detail: 'The pack is sold as a deck-customising kit with no official mixing procedure. '
          + 'The rulebook suggests about half time bonuses, a quarter powerups and a quarter '
          + 'curses, adjustable to taste. Card counts by type are from community inventories, '
          + 'not an official list.',
        icon: 'layer-group',
        basis: 'interp',
        facts: [
          fact(`${num(deck.pool.total)} cards in the full pool`, 'layer-group'),
          fact(`${pct(deck.poolCurseShare, 0)} curses · rulebook `
            + `${pct(deck.rulebookShare.curse, 0)}`, 'hand-sparkles', 'warning'),
          fact(`${num(twins)} curses in two unit versions`, 'clone'),
        ],
      });

    // `unsettled` is set by the audit (size-aware); no cost value is printed.
    const unsettled = curses.filter((c) => c.pack === 'vol1' && c.action !== 'remove'
      && c.unsettled === true).sort((a, b) => cmpStr(a.id, b.id));
    if (unsettled.length) {
      const n = unsettled.length;
      const sentences = unsettled.map((c) => get(VOL1_UNSETTLED_SENTENCE, c.id))
        .filter((t) => typeof t === 'string' && t);
      add('vol1_unsettled_cards', 49,
        `Settle ${num(n)} Expansion Pack Vol. 1 card${n !== 1 ? 's' : ''} before you shuffle: `
        + `${s3Join(unsettled.map((c) => shortCurseName(c.name)))}. `
        + `${sentences.join(' ')}${sentences.length ? ' ' : ''}`
        + 'Agree a reading for each, or leave it out.',
        'community card transcriptions; interpretation vol1_unsettled_costs', false, {
          lead: 'Settle the unclear cards first',
          detail: 'None of these readings is confirmed by an official source, and no verdict on '
            + 'this page depends on them.',
          icon: 'circle-question',
          basis: 'interp',
          facts: [fact(`${num(n)} card${n !== 1 ? 's' : ''} to agree`, 'circle-question',
            'warning')],
          items: unsettled.map((c) => ({ id: c.id, label: shortCurseName(c.name) })),
        });
    }
  }

  // 8 · when it ends
  const medianLast = get(metrics, 'medianLastDepartureS');
  if (medianLast) {
    const assumedCaveat = 'On this run the timetable is assumed from OpenStreetMap, so treat '
      + 'this time as a default to agree on, not a measurement — and check the real last '
      + 'departures.';
    add('end_timer', 50,
      `Set an end-of-game timer at ${hhmm(Number(medianLast) - 1800)}. That is 30 minutes `
      + 'before the median last departure, which is the point after which a hider in an '
      + 'average zone can no longer get anywhere — including home.'
      // On an assumed schedule the quoted time is the synthesizer's window read back.
      + (assumed ? ` ${assumedCaveat}` : ''),
      `median last departure ${hhmm(Number(medianLast))}`, false, {
        lead: 'Set an end-of-game timer',
        detail: 'The timer is 30 minutes before the median last departure. After that a hider in an '
          + 'average zone can no longer get anywhere, including home.'
          + (assumed ? ` ${assumedCaveat}` : ''),
        icon: 'stopwatch',
        basis: 'feed',
        facts: [
          fact(`timer ${hhmm(Number(medianLast) - 1800)}`, 'stopwatch', 'brand'),
          fact(`last bus ${hhmm(Number(medianLast))}`, 'bus'),
        ],
        degrade: assumed ? 'assumed_schedule' : null,
      });
  }

  // 9 · fares
  // On a merged run `fare_attributes` holds one feed's rows (gtfs/merge.js), so
  // the sentence names that operator via `feed.fareAgency` when it is known.
  if (feed !== null) {
    const fares = (feed.tables && get(feed.tables, 'fare_attributes')) || [];
    if (fares.length) {
      const row = fares[0];
      const price = getNum(row, 'price', '');
      const currency = getNum(row, 'currency_type', '');
      const transfers = getNum(row, 'transfers', '');
      let note = '';
      if (transfers !== '') {
        note = String(transfers) !== '0'
          ? ' Transfers are included.'
          : ' Transfers are not included, so budget a fare per boarding.';
      }
      const fareAgency = String(get(feed, 'fareAgency') || '');
      const whose = fareAgency ? `on ${fareAgency}` : 'in this feed';
      const fareText = fare(price, currency);
      const fareFacts = [fact(`${fareText} per ride`, 'ticket')];
      if (transfers !== '') {
        fareFacts.push(String(transfers) !== '0'
          ? fact('transfers included', 'circle-check', 'success')
          : fact('no free transfers', 'circle-xmark', 'warning'));
      }
      if (fareAgency) fareFacts.push(fact(fareAgency, 'building'));
      add('carry_fare', 55,
        `Carry fare. A single ride is ${fareText} ${whose}.${note} Both sides `
        + 'will board more often than they expect.',
        'fare_attributes.txt', false, {
          lead: 'Carry fare',
          detail: 'Both sides will board more often than they expect.',
          icon: 'ticket',
          basis: 'feed',
          facts: fareFacts,
        });
    }
  }

  // 10 · the size's own limits
  add('answer_limits', 60,
    `A ${capWord(size.name)} game gives ${num(size.photoLimitMin)} minutes to answer a photo `
    + `question and ${num(size.otherLimitMin)} minutes for everything else, and the Move `
    + `powerup grants ${num(size.moveGrantMin)} minutes. Time every answer out loud.`,
    `rulebook size table, ${size.name}`, false, {
      lead: 'Time every answer out loud',
      detail: `Answer limits for a ${capWord(size.name)} game, plus what the Move powerup grants.`,
      icon: 'hourglass-half',
      basis: 'rulebook',
      facts: [
        fact(`photo ${mins(size.photoLimitMin)}`, 'camera'),
        fact(`any other question ${mins(size.otherLimitMin)}`, 'circle-question'),
        fact(`Move ${mins(size.moveGrantMin)}`, 'person-running'),
      ],
    });
  if (vol1) {
    // ON variant: reads only EXPANSION_DECK, so it holds even if the expansion audit failed.
    const hand = EXPANSION_DECK.baseHand;
    const expand2 = EXPANSION_DECK.powerups.find((p) => p.key === 'draw2_expand2').expandBy;
    add('hand_limit', 61,
      `Hand limit is ${num(hand.limit)}. Draw 1, Expand 1 raises it by ${num(hand.expandBy)} `
      + 'per play, and Expansion Pack Vol. 1 adds Draw 2, Expand 2, which raises it by '
      + `${num(expand2)}. By players' transcriptions of the cards, Open Mind, or a Sniper the `
      + 'seekers fail, removes the limit altogether, so no fixed maximum is quoted. Going over '
      + 'forces an immediate play-or-discard, and time bonuses, percentage ones included, only '
      + 'count if you are still holding them at the end.',
      'rulebook, hider deck; Expansion Pack Vol. 1 reference rules (Draw 2, Expand 2); card '
      + 'transcriptions (Open Mind, Sniper); interpretation vol1_sources', false, {
        lead: `Start the hand limit at ${num(hand.limit)} cards`,
        detail: `Draw 1, Expand 1 adds ${num(hand.expandBy)} per play and the pack's Draw 2, `
          + `Expand 2 adds ${num(expand2)}, each for the rest of the round. Open Mind, or a `
          + 'failed Sniper, lifts the limit altogether, so no maximum is quoted; both effects '
          + 'are known only from players\' transcriptions of the cards. Going over the limit '
          + 'forces an immediate play-or-discard. Time bonuses count only if you are still '
          + 'holding the card at the end.',
        icon: 'hand',
        // 'interp', not 'rulebook': the no-maximum claim rests on transcription-only effects.
        basis: 'interp',
        facts: [
          fact(`Draw 1, Expand 1 · +${num(hand.expandBy)}`, 'up-right-from-square'),
          fact(`Draw 2, Expand 2 · +${num(expand2)}`, 'up-right-from-square'),
          fact('no fixed maximum', 'hand', 'warning'),
        ],
      });
  } else {
    add('hand_limit', 61,
      'Hand limit is 6, raised to 7 or 8 only by the Draw 1, Expand 1 powerup. Going over forces an immediate '
      + 'play-or-discard, and time bonuses only count if you are still holding them at the end.',
      'rulebook, hider deck', false, {
        lead: `Cap the hand at ${num(6)} cards`,
        detail: `Only the Draw 1, Expand 1 powerup raises the cap, one card per play, to ${num(8)} `
          + 'at most. Going over the limit forces an immediate play-or-discard. Time bonuses count '
          + 'only if you are still holding the card at the end.',
        icon: 'hand',
        basis: 'rulebook',
        facts: [
          fact('Draw 1, Expand 1 powerup', 'up-right-from-square'),
          fact(`up to ${num(8)}`, 'hand'),
        ],
      });
  }

  // 11 · frequency and reachability warnings
  // Gated off on an assumed schedule: C1 is dropped there for the same reason.
  const headway = nullish(get(metrics, 'medianHeadwayMin'));
  if (!assumed && headway !== null && Number(headway) > 30) {
    add('check_timetable', 62,
      `Agree that either side may check live departures at any time. The median stop here `
      + `sees a bus every ${mins(Number(headway))}; without the timetable the game becomes a `
      + 'coin flip about which bus somebody caught.',
      `C1 median_headway_min = ${num(Number(headway), 1)}`, false, {
        lead: 'Allow live departure checks at any time',
        detail: `The median stop here sees a bus every ${mins(Number(headway))}; without the `
          + 'timetable the game becomes a coin flip about which bus somebody caught.',
        icon: 'calendar-check',
        basis: 'feed',
      });
  }
  const reach = nullish(get(metrics, 'reachableZoneShare'));
  if (reach !== null && Number(reach) < 0.85) {
    add('reachability_brief', 64,
      `Warn the hider that only ${pct(Number(reach))} of the map is reachable inside the `
      + 'hiding period from the start location. Plan the journey before the clock starts — '
      + 'the rulebook\'s advice is to go somewhere you know you can get to.',
      `A2 reachable_zone_share = ${num(Number(reach), 3)}`, false, {
        lead: 'Plan the ride before the clock starts',
        detail: 'Warn the hider; the share is measured from the start location. The rulebook\'s '
          + 'advice is to go somewhere you know you can get to.',
        icon: 'route',
        basis: 'feed',
        facts: [fact(`${pct(Number(reach))} reachable in hiding period`, 'route', 'neutral',
          fillPct(Number(reach)))],
      });
  }

  // 11b · Expansion Pack Vol. 1's new card types (ON only; EXPANSION_DECK numbers only)
  if (vol1) {
    const percent = EXPANSION_DECK.percentBonuses;
    add('vol1_percent_bonuses', 63,
      'Score percentage time bonuses at the end of the round, on hiding time alone. Each card '
      + 'is worth its percentage of the hider\'s time before any other time bonus, and several '
      + 'cards add up without compounding. By players\' count the pack has '
      + `${num(percent[0].count)} at ${pct(percent[0].share, 0)} and ${num(percent[1].count)} `
      + `at ${pct(percent[1].share, 0)}. It does not say how Tiny Home or Seventh Seal interact `
      + 'with them, so agree that first.',
      'Expansion Pack Vol. 1 reference rules (scoring); card values and counts from community '
      + 'inventories', false, {
        lead: 'Score percentage bonuses on hiding time alone',
        detail: 'A percentage card counts only if it is still in the hand at the end, like any '
          + 'time bonus. It is a share of the hiding time excluding every other bonus, and two '
          + 'cards add, they do not multiply. The card values and counts in the text are '
          + 'players\' counts, not an official list. Whether Tiny Home\'s boost or Seventh '
          + 'Seal\'s doubling touches them is not stated anywhere.',
        icon: 'hourglass-half',
        // The lead and both facts are the official scoring rule; the counts stay in the text.
        basis: 'rulebook',
        facts: [fact('hiding time only', 'clock'), fact('add, never compound', 'equals')],
      });
    const trap = EXPANSION_DECK.timeTrap;
    add('vol1_time_traps', 65,
      'Place a time trap only on a transit station that is a valid hiding zone. The card '
      + 'leaves your hand when you place it, and any time it earns is added to your hiding time '
      + 'at once. Passing through a station means riding a line that physically runs through '
      + 'it, on the same side of the road for a bus stop. By players\' count the pack has '
      + `${num(trap.count)}. How fast a trap grows and when it pays out are known only from one `
      + 'player\'s transcription of the card, so read those off your own card.',
      'Expansion Pack Vol. 1 reference rules (placement, timing, passing through); trap count '
      + 'from community inventories; interpretation vol1_trap_details', false, {
        lead: 'Place time traps on hiding-zone stations',
        detail: 'Placement, leaving the hand, the immediate award and what passing through '
          + 'means are official. The growth rate and the payout trigger rest on one '
          + 'transcription of the card, so this page prints no numbers for them.',
        icon: 'stopwatch',
        basis: 'rulebook',
        facts: [
          fact('hiding-zone stations only', 'location-dot'),
          fact('leaves the hand when placed', 'hand'),
        ],
      });
  }

  // 12 · borderline questions
  const borderline = questions.filter((q) => q.borderline);
  if (borderline.length) {
    const subjects = [];
    for (const q of borderline.slice().sort((a, b) => cmpStr(a.id, b.id))) {
      if (subjects.includes(q.label)) continue;
      subjects.push(q.label);
    }
    const sample = s3Join(subjects.slice(0, 3));
    const changes = `${num(borderline.length)} question${borderline.length !== 1 ? 's' : ''} `
      + 'would change status if you drew the line slightly wider.';
    add('settle_borderline', 66,
      `Settle the edge cases out loud before the round. ${sample}`
      + `${subjects.length > 3 ? '…' : ''} ${subjects.length !== 1 ? 'sit' : 'sits'} just `
      + `outside the border, so ${changes} A player checking on their phone will see the `
      + 'feature and argue.',
      `${num(borderline.length)} borderline question${borderline.length !== 1 ? 's' : ''} `
      + `across ${num(subjects.length)} subject${subjects.length !== 1 ? 's' : ''}`,
      true, {
        lead: 'Settle the edge cases out loud',
        detail: 'Each sits just outside the border and would change status if the line were '
          + 'drawn slightly wider. A player checking on their phone will see the feature and argue.',
        icon: 'circle-half-stroke',
        basis: 'feed',
        facts: [fact(`${num(borderline.length)} question${borderline.length !== 1 ? 's' : ''} `
          + 'on the line', 'circle-half-stroke', 'warning')],
        // One chip per question: the matching and measuring twins share a label.
        items: borderline.slice().sort((a, b) => cmpStr(a.id, b.id))
          .map((q) => ({ id: q.id, label: `${q.label} · ${capWord(q.category)}` })),
      });
  }

  // 13 · rail-free feeds
  const railIds = ['measuring.rail_station', 'measuring.high_speed_rail', 'tentacle.metro_line',
    'photo.train_platform'];
  const railDead = questions.filter((q) => railIds.includes(q.id) && q.status === 'dead');
  if (railDead.length >= 2) {
    const railSorted = railDead.slice().sort((a, b) => cmpStr(a.id, b.id));
    const names = s3Join(railSorted.map((q) => q.label));
    add('no_rail_note', 67,
      `There is no rail mode in this feed, so ${names} can't be answered here. Brief the seekers: that is `
      + `${num(railDead.length)} question${railDead.length !== 1 ? 's' : ''}.`,
      // A merged real-plus-OSM run read part of the mode set off OSM route
      // relations, so the evidence names that source. A purely synthesized
      // source is all rail and never lands here.
      assumed
        ? 'Route types, partly synthesized from OSM route tags: none in the rail-like set'
        : 'GTFS route types: no route_type in the rail-like set', false, {
        lead: 'Brief the seekers on rail',
        detail: 'There is no rail mode in this feed, so '
          + `${railDead.length === 2 ? 'neither' : 'none'} of these can be answered here.`,
        icon: 'train',
        basis: 'feed',
        items: railSorted.map((q) => ({ id: q.id, label: q.label })),
        facts: [fact(`${num(railDead.length)} rail question${railDead.length !== 1 ? 's' : ''} `
          + 'unanswerable', 'train', 'danger')],
        degrade: assumed ? 'assumed_schedule' : null,
      });
  }

  // 14 · long games need rest
  if (size.name === 'large') {
    add('rest_periods', 70,
      'Agree rest periods in advance — at least 10 hours is the rulebook\'s recommendation — '
      + 'and remember that everyone resumes from their exact position, and that the '
      + 'publicly-accessible test for a hiding spot does not apply during a rest period.',
      'rulebook, game sizes', false, {
        lead: 'Agree rest periods in advance',
        detail: 'At least 10 hours is the rulebook\'s recommendation. Everyone resumes from '
          + 'their exact position, and the publicly-accessible test for a hiding spot does not '
          + 'apply during a rest period.',
        icon: 'moon',
        basis: 'rulebook',
      });
  }

  // 15 · the one rule that always fires
  add('safety_exclusions', 90,
    'Before anything else, agree which areas are off the map because someone does not feel '
    + 'safe going there. The rulebook requires this conversation and refuses to automate '
    + 'it. Exclude those stops and routes so every number on these pages matches the map '
    + 'you are playing.',
    'rulebook, safety',
    true, {
      lead: 'Agree the safety exclusions first',
      detail: 'Areas someone does not feel safe going to are off the map. The rulebook requires '
        + 'this conversation and refuses to automate it. Exclude those stops and routes so '
        + 'every number here matches the map you play.',
      icon: 'shield-heart',
      basis: 'rulebook',
    });

  out.sort((a, b) => (a.priority - b.priority) || cmpStr(a.id, b.id));
  return out;
}

/**
 * The browser's stand-in for `sys.argv`: an echo of the Options form for
 * `Provenance.argv` (CONTRACT.md §(b)). Only non-default fields, in a fixed key
 * order, so identical submissions give identical provenance. A merged run echoes
 * one `--feed <label>` per source in merge order instead of the single positional.
 */
function synthArgv(opts, feeds = []) {
  const argv = [];
  const src = get(opts, 'source');
  if (feeds.length > 1) {
    for (const f of feeds) argv.push('--feed', String(f.label || f.source || ''));
  } else if (typeof src === 'string' && src) argv.push(src);
  else if (src && typeof src === 'object' && src.name) argv.push(String(src.name));
  // Not an actual flag, but §(b) asks what was requested; echoed only when set.
  if (get(opts, 'worldBaseUrl')) argv.push('--world-base-url', String(opts.worldBaseUrl));
  if (get(opts, 'asOf')) argv.push('--as-of', String(opts.asOf));
  if (get(opts, 'sizeOverride')) argv.push('--size', String(opts.sizeOverride));
  if (nullish(get(opts, 'zoneRadiusM')) !== null) {
    argv.push('--zone-radius', String(opts.zoneRadiusM));
  }
  if (nullish(get(opts, 'hidingPeriodMin')) !== null) {
    argv.push('--hiding-period', String(opts.hidingPeriodMin));
  }
  if (get(opts, 'startStopId')) argv.push('--start-stop', String(opts.startStopId));
  if (get(opts, 'borderShape') && opts.borderShape !== 'bbox') {
    argv.push('--border-shape', String(opts.borderShape));
  }
  const bb = get(opts, 'borderBbox');
  if (bb) argv.push('--border-bbox', bb.join(','));
  for (const sid of (get(opts, 'excludeStops') || [])) argv.push('--exclude-stop', String(sid));
  for (const rid of (get(opts, 'excludeRoutes') || [])) argv.push('--exclude-route', String(rid));
  if (get(opts, 'departure')) argv.push('--departure', String(opts.departure));
  if (get(opts, 'boardSlackS')) argv.push('--board-slack', String(opts.boardSlackS));
  if (get(opts, 'offline')) argv.push('--offline');
  if (get(opts, 'refresh')) argv.push('--refresh');
  // Only when ON, so a base-game run's command line is the one it always was.
  if (Boolean(get(opts, 'expansionVol1'))) argv.push('--expansion-vol1');
  return argv;
}

const AFFECT_METRIC_ID = /^([A-F]\d|IR\d|[RSEAX]\d)$/;
const QUESTION_LABEL = new Map(QUESTIONS.map((q) => [q.id, q.label]));
const QUESTION_CATEGORY = new Map(QUESTIONS.map((q) => [q.id, q.category]));
// Both curse lists, unconditionally: no base `affects` entry equals an expansion id
// (asserted in catalogue.js), so a base-game run links exactly what it always did.
const CURSE_NAME = new Map(CURSES.concat(EXPANSION_CURSES).map((c) => [c.id, c.name]));

/**
 * Classify one `INTERPRETATIONS[].affects` entry as a metric, hider's-guide metric, cap,
 * question, curse or free text. A cap carries its short label, never its id. Radar and Thermometer share
 * question labels ('3 Miles'), so theirs are prefixed with the category.
 */
function affectLink(entry, guideMetrics = []) {
  const id = String(entry);
  if (id.startsWith('CAP_')) return { kind: 'cap', id, label: CAP_LABEL[id] || id };
  // A hider's-guide metric: its id collides with a report metric, so it is never a `metric`.
  if (guideMetrics.includes(id)) return { kind: 'guide', id, label: id };
  if (AFFECT_METRIC_ID.test(id)) return { kind: 'metric', id, label: id };
  if (QUESTION_LABEL.has(id)) {
    const cat = QUESTION_CATEGORY.get(id);
    const label = (cat === 'radar' || cat === 'thermometer')
      ? `${capWord(cat)} · ${QUESTION_LABEL.get(id)}`
      : QUESTION_LABEL.get(id);
    return { kind: 'question', id, label };
  }
  if (CURSE_NAME.has(id)) return { kind: 'curse', id, label: CURSE_NAME.get(id) };
  return { kind: 'text', id, label: id };
}

/**
 * Assemble the provenance block: what was fetched, what was assumed. Contains no
 * timestamp not derived from `feed_info` or `options.asOf`. `border` is read only
 * for its `derivation`, which picks the `map_border_derivation` wording.
 *
 * @param {Object} opts @param {Object} feed @param {Object} geo @param {Object} size
 * @param {string} asOf @param {string[]} degradations
 * @param {Object|null} [border] the run's `Border`, for its `derivation`
 * @returns {Object} a `Provenance`
 */
export function buildProvenance(opts, feed, geo, size, asOf, degradations, border = null) {
  // One row per input feed, in merge order; §09 prints them all.
  const feeds = Array.from(get(feed, 'sources') || []);
  let agencies = [];
  for (const row of ((feed.tables && get(feed.tables, 'agency')) || [])) {
    agencies.push({
      name: getNum(row, 'agency_name', '') || feed.agencyName,
      url: getNum(row, 'agency_url', '') || feed.agencyUrl,
      timezone: getNum(row, 'agency_timezone', '') || feed.timezone,
    });
  }
  if (!agencies.length) {
    agencies = [{ name: feed.agencyName, url: feed.agencyUrl, timezone: feed.timezone }];
  }

  // One row per category.
  const overpass = [];
  const queries = (geo.queries || []).slice()
    .sort((a, b) => cmpStr(a.key, b.key) || cmpStr(a.cacheKey, b.cacheKey));
  for (const q of queries) {
    overpass.push({
      key: q.key,
      selector: q.selector,
      bbox: Array.from(q.bbox),
      count: q.count,
      cacheKey: q.cacheKey,
      endpoint: q.endpoint,
      partial: q.partial,
      source: q.source,
      layer: nullish(q.layer),
    });
  }

  const adminLevels = Object.create(null);
  for (const k of ['1', '2', '3', '4']) adminLevels[k] = nullish(get(geo.admin.ordinals, k));

  const derivation = border && typeof border.derivation === 'string' ? border.derivation : '';
  const synthesized = feeds.some((r) => r && r.synthesized);
  // Expansion Pack Vol. 1's interpretations join the list before the sort, only when ON.
  const interpretations = (Boolean(get(opts, 'expansionVol1'))
    ? INTERPRETATIONS.concat(EXPANSION_INTERPRETATIONS)
    : INTERPRETATIONS.slice())
    .sort((a, b) => cmpStr(a.id, b.id))
    .map((row) => {
      const text = (row.byDerivation && derivation && row.byDerivation[derivation]) || row.text;
      const lead = (row.byDerivationLead && derivation && row.byDerivationLead[derivation])
        || row.lead || '';
      const out = {
        id: row.id,
        text,
        affects: Array.from(row.affects),
        explain: { lead, detail: text },
        applies: row.id.startsWith('osm_synth_') ? synthesized : true,
        affectLinks: row.affects.map((a) => affectLink(a, row.guideMetrics || [])),
      };
      if (row.groups) {
        out.groups = row.groups.map((g) => ({ label: g.label, basis: g.basis, ids: Array.from(g.ids) }));
      }
      if (row.data) out.data = row.data;
      return out;
    });

  return {
    feedUrl: feed.source,                       // feed_url
    feedSha256: feed.sha256,                    // feed_sha256
    feedVersion: feed.feedVersion,              // feed_version
    publisher: feed.publisher,
    feedStart: feed.feedStart,                  // feed_start
    feedEnd: feed.feedEnd,                      // feed_end
    asOf,                                       // as_of
    agencies,
    generator: GENERATOR,
    version: VERSION,
    argv: synthArgv(opts, feeds),
    feeds,
    overpass,
    osmAvailable: geo.available,                // osm_available
    osmNotes: Array.from(geo.notes || []),      // osm_notes
    adminLevels,                                // admin_levels
    // The manifest's `admin_source` ('overture' / 'osm'); `geo.admin.source` only
    // ever holds 'world' or 'unknown'.
    adminSource: geo.admin.adminSource || geo.admin.source,   // admin_source
    countryCode: geo.admin.countryCode,         // country_code
    countryName: geo.admin.countryName,         // country_name
    placeName: geo.admin.placeName,             // place_name
    gameSize: size.name,                        // game_size
    sizeInferred: size.inferred,                // size_inferred
    hidingPeriodMin: size.hidingPeriodMin,      // hiding_period_min
    zoneRadiusM: rhu(size.zoneRadiusM, 3),      // zone_radius_m
    catalogueSize: size.catalogueSize,          // catalogue_size
    greedyK: getNum(S3_GREEDY_K, size.name, 4), // greedy_k
    seekerSampleCap: SEEKER_SAMPLE_CAP,         // seeker_sample_cap
    startStopId: nullish(get(opts, 'startStopId')),   // start_stop_id
    departure: get(opts, 'departure'),
    boardSlackS: get(opts, 'boardSlackS'),      // board_slack_s
    excludedStops: Array.from(get(opts, 'excludeStops') || []),   // excluded_stops
    excludedRoutes: Array.from(get(opts, 'excludeRoutes') || []), // excluded_routes
    // 'landing', 'suggestion' or null. Echoed only; `argv` deliberately ignores it
    // so a hand-typed and a suggested box reproduce the same command line.
    borderSource: nullish(get(opts, 'borderSource')),
    llmUsed: false,                             // llm_used — no LLM path exists in this tool
    // IndexedDB when it opens, else a per-run Map; `memory`
    // here explains why the next run refetched. Read from the module because the
    // Cache never reaches the scoring layer.
    cacheBackend: cacheBackend(),
    interpretations,
    degradations: Array.from(degradations || []),
  };
}
