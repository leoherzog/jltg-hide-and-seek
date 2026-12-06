#!/usr/bin/env node
// tools/test-expansion.mjs — Expansion Pack Vol. 1, checked without a network
//
// The pack is catalogue data plus four pure functions: `auditExpansionCurses`
// (rules/audit.js), the gated half of `curseCounts` (osm/geodata.js), `stationClearance`
// (gtfs/network.js) and the ON rules of `deriveRecommendations` (rules/score.js). Each is
// proven here from inline fixtures: no feed, no world files, no HTTP. `tools/smoke.mjs`
// runs the same toggle end to end on the reference feed.
//
// Asserted, in order:
//   1  the catalogue: EXPANSION_CURSES, EXPANSION_DECK, EXPANSION_DISTANCE_GATES,
//      EXPANSION_STATION_CLEARANCE and EXPANSION_INTERPRETATIONS, with the settled name
//      and wording fixes;
//   2  the geodata gate, on a stub world: OFF answers exactly the base keys and reads no
//      Vol. 1 layer; ON adds the eight count rows, four from data already in hand and
//      four from the pack's count-only layers where the manifest lists them, with the
//      grocery and shop fallbacks and the null source of a layer a world lacks; a
//      missing source stays absent, never zero; each layer's selector names exactly the
//      values of its `where` in tools/osm-world/categories.json;
//   3  the audit: every distance gate's remove / warn / keep boundaries at every size,
//      the shorter twin, the strict comparison, the larger reach, the missing-box path;
//      a zero count warns and never removes, null keeps with a degrade, the fallback and
//      own-layer wordings, the not-measured state of a world without the Vol. 1 layers,
//      the unmeasured rows always keep; the spending, two-seeker and size-dependent
//      unsettled flags; Hide-And-Seek-Ception's clearance row and the station-clearance
//      grid it reads;
//   4  the house rules: OFF unchanged by the flag, the ON variants and the five new
//      rules, the Explain rule on every ON rule, unique priorities.
//
// `--head <dir>` also compares every OFF output with the code at HEAD, and the two
// things the pack's own world layers must leave as they were until a world lists them:
// ON curseCounts on a world without those layers, and the Pomologist and Bargain Hunter
// rows on the grocery and shop fallbacks. <dir> holds a HEAD copy of the worker
// modules (the commit before the change under test), made with
//   mkdir -p <dir> && git archive HEAD rules lib gtfs osm | tar -x -C <dir>
// Without it those checks print SKIP and do not fail.
//
// `normaliseRerunOptions` lives in app.js, which touches `document` at import and so
// cannot load in Node: it is not covered here and prints SKIP.
//
// Shape and relation assertions on fixtures this file owns, never golden numbers.
//
//   node tools/test-expansion.mjs [--quiet] [--head <dir>]

import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import {
  CURSES, QUESTIONS, INTERPRETATIONS, EXPANSION_CURSES, EXPANSION_INTERPRETATIONS,
  EXPANSION_DECK, EXPANSION_DISTANCE_GATES, VOL1_GATE_RARE_SHARE,
  EXPANSION_STATION_CLEARANCE, VOL1_STATION_CLEARANCE_M, VOL1_CLEAR_GROUND_RARE_SHARE,
} from '../rules/catalogue.js';
import { auditCurses, auditExpansionCurses } from '../rules/audit.js';
import { deriveRecommendations } from '../rules/score.js';
import {
  GEO_CATEGORIES, CURSE_PREDICATE_MAP, CURSE_PREDICATE_SELECTORS, CURSE_WORLD_LAYERS,
  CURSE_FROM_CATEGORY, CURSE_FROM_DENSITY, CURSE_CATEGORY_ALIASES,
  EXPANSION_CURSE_FROM_CATEGORY, EXPANSION_CURSE_SUMS, EXPANSION_CURSE_PREDICATE_MAP,
  EXPANSION_CURSE_PREDICATE_SELECTORS, EXPANSION_CURSE_WORLD_LAYERS, EXPANSION_CURSE_FALLBACKS,
  EXPANSION_CURSE_LAYER_SELECTORS, curseCounts, emptyGeoData,
} from '../osm/geodata.js';
import {
  S1_SIZE_PARAMS, stationClearance, CLEARANCE_MAX_CELLS, CLEARANCE_MIN_CELL_M,
} from '../gtfs/network.js';
import {
  M_PER_MILE, M_PER_KM, DEGRADE_KIND, cmpStr, miles, km, num, pct, capWord, explainText,
} from '../lib/core.js';
import { haversineM } from '../lib/geo.js';

const argv = process.argv.slice(2);
const QUIET = argv.includes('--quiet');
const headArg = argv.indexOf('--head');
const HEAD_DIR = headArg >= 0 && argv[headArg + 1] ? path.resolve(argv[headArg + 1]) : null;

let passed = 0;
let failed = 0;
let skipped = 0;

function ok(cond, label) {
  if (cond) {
    passed++;
    if (!QUIET) console.log(`  ok   ${label}`);
  } else {
    failed++;
    console.error(`  FAIL ${label}`);
  }
}

function eq(actual, expected, label) {
  ok(Object.is(actual, expected), `${label}: ${JSON.stringify(actual)} `
    + (Object.is(actual, expected) ? '' : `(wanted ${JSON.stringify(expected)})`));
}

/** Deep equality through JSON (key order included), with a short diff on failure. */
function same(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  const cut = (s) => (String(s).length > 240 ? `${String(s).slice(0, 240)}…` : String(s));
  ok(a === b, a === b ? label : `${label}: ${cut(a)} (wanted ${cut(b)})`);
}

function skip(label) {
  skipped++;
  console.log(`  SKIP ${label}`);
}

function section(title) {
  if (!QUIET) console.log(`\n${title}`);
}

const sortedIds = (rows) => rows.map((r) => r.id).sort(cmpStr);
const wordCount = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;

/** Number tokens, '1,490' and '24.02' whole: the Explain rule compares tokens, not digits. */
const numbersIn = (s) => String(s ?? '').match(/\d+(?:[.,]\d+)*/g) || [];

/**
 * CONTRACT.md §(b) `Explain`: every number in `lead` or in a fact also appears in the
 * record's full string.
 */
function explainHolds(lead, facts, full) {
  const have = new Set(numbersIn(full));
  return [...numbersIn(lead), ...(facts || []).flatMap((f) => numbersIn(f.text))]
    .every((n) => have.has(n));
}

// ── fixtures ────────────────────────────────────────────────────────────────────

/** A game size as `inferGameSize` builds it, with optional overrides. */
const sizeOf = (name, over = {}) => ({ name, ...S1_SIZE_PARAMS[name], ...over });
const SIZES = Object.freeze(['small', 'medium', 'large']);
const SIZE_INDEX = Object.freeze({ small: 0, medium: 1, large: 2 });

/** A border box with no diagonal, so a gate's reach is `diameterM + 2 × zoneRadiusM`. */
const DOT = Object.freeze([43.0, -85.7, 43.0, -85.7]);
/** A real box, roughly 0.3° of latitude by 0.4° of longitude (S, W, N, E). */
const WIDE = Object.freeze([42.85, -85.9, 43.15, -85.5]);

/** A GeoData as the audit reads it; `sources` becomes `curseSources` only when given. */
const geoOf = ({ available = true, counts = {}, bbox = DOT, sources } = {}) => {
  const geo = {
    available, curseCounts: counts, bbox: bbox === null ? undefined : Array.from(bbox),
  };
  if (sources !== undefined) geo.curseSources = sources;
  return geo;
};
/** The expansion audit; `vol1` (the worker's measurements) is passed only when given. */
const audit = (size, geo, metrics, vol1) => (vol1 === undefined
  ? auditExpansionCurses(size, geo, {}, null, metrics)
  : auditExpansionCurses(size, geo, {}, null, metrics, vol1));
const rowOf = (rows, id) => rows.find((r) => r.id === id);

/** Predicates decided without OpenStreetMap: the map's width and the feed's stops. */
const NON_OSM = Object.freeze(['distance_gate', 'station_clearance']);
const GATE_IDS = Object.freeze(EXPANSION_CURSES
  .filter((c) => c.predicateKey === 'distance_gate').map((c) => c.id));
const COUNT_IDS = Object.freeze(EXPANSION_CURSES
  .filter((c) => c.predicateKey !== null && !NON_OSM.includes(c.predicateKey)).map((c) => c.id));
const UNMEASURED_IDS = Object.freeze(['anonymous_benefactor', 'queue', 'quill', 'shrewd_critic']);
const CLEARANCE_IDS = Object.freeze(['hide_and_seek_ception']);
const TWO_SEEKER_IDS = Object.freeze(['hide_and_seek_ception', 'mind_meld',
  'passenger_princess', 'zipped_lip']);
const SPENDING_IDS = Object.freeze(['anonymous_benefactor', 'post_office']);

/** The resolved gates, as the spec prints them: the shorter twin per size. */
const GATE_TEXT = Object.freeze({
  blind_wanderer: ['2 mi', '6 mi', '30 km'],
  freewheeler: ['2 mi', '8 km', '80 km'],
  landline: ['2 mi', '8 km', '80 km'],
  plagued_word: ['1 mi', '3 mi', '40 km'],
});

/** A gate in metres: the shorter of the mile and kilometre printings. */
function gateM(id, sizeName) {
  const g = EXPANSION_DISTANCE_GATES[id];
  const i = SIZE_INDEX[sizeName];
  return Math.min(g.mi[i] * M_PER_MILE, g.km[i] * M_PER_KM);
}

/** `diameterM` that puts the reach exactly at `reach` on the DOT box. */
const diameterFor = (reach, size) => reach - 2 * size.zoneRadiusM;

// ── 1 · the catalogue ─────────────────────────────────────────────────────────

function testCatalogue() {
  section('1 · the catalogue');
  const ids = EXPANSION_CURSES.map((c) => c.id);
  const byId = Object.fromEntries(EXPANSION_CURSES.map((c) => [c.id, c]));

  eq(EXPANSION_CURSES.length, 50, 'EXPANSION_CURSES has 50 rows');
  ok(Object.isFrozen(EXPANSION_CURSES) && EXPANSION_CURSES.every((c) => Object.isFrozen(c)),
    'EXPANSION_CURSES and every row are frozen');
  eq(new Set(ids).size, 50, 'Vol. 1 curse ids are unique');
  ok(ids.every((id) => /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(id)),
    'Vol. 1 curse ids are snake_case and dot-free');
  const taken = new Set([
    ...CURSES.map((c) => c.id), ...QUESTIONS.map((q) => q.id),
    ...INTERPRETATIONS.map((r) => r.id), ...EXPANSION_INTERPRETATIONS.map((r) => r.id),
  ]);
  ok(ids.every((id) => !taken.has(id)),
    'Vol. 1 curse ids are disjoint from base curses, questions and both interpretation lists');
  ok(!INTERPRETATIONS.some((r) => r.affects.some((a) => ids.includes(a))),
    'no base interpretation affects a Vol. 1 curse id, so the wider CURSE_NAME is OFF-safe');
  const FIELDS = ['id', 'minSeekers', 'name', 'pack', 'predicateKey', 'removalRule',
    'spending', 'test', 'tier'];
  ok(EXPANSION_CURSES.every((c) => Object.keys(c).sort(cmpStr).join() === FIELDS.join()),
    'every row carries exactly the nine contract fields, so no card text can ride along');
  eq(CURSES.length, 24, 'the base deck is still 24 curses');

  // Names.
  eq(new Set(CURSES.concat(EXPANSION_CURSES).map((c) => c.name)).size, 74,
    'the 74 names across both decks are unique');
  ok(EXPANSION_CURSES.every((c) => /^Curse of (the )?[A-Z0-9]/.test(c.name)),
    'every Vol. 1 name starts "Curse of", with or without "the"');
  eq(byId.featherless_flight && byId.featherless_flight.name, 'Curse of Featherless Flight',
    'Featherless Flight is named with no "the"');
  eq(byId.featherless_flight.name.replace(/^Curse of (the )?/, ''), 'Featherless Flight',
    'its short name is "Featherless Flight"');
  const packText = JSON.stringify([EXPANSION_CURSES, EXPANSION_INTERPRETATIONS, EXPANSION_DECK]);
  ok(!/the Featherless/i.test(packText), 'no Vol. 1 string says "the Featherless"');

  // Tiers and order: tier 2, 3, 4, alphabetical by id inside each, as CURSES is.
  const tiers = {};
  for (const c of EXPANSION_CURSES) tiers[c.tier] = (tiers[c.tier] || 0) + 1;
  same(Object.keys(tiers).map(Number).sort((a, b) => a - b).map((t) => [t, tiers[t]]),
    [[2, 4], [3, 13], [4, 33]], 'the tier tuple');
  ok(EXPANSION_CURSES.every((c, i) => i === 0 || (() => {
    const p = EXPANSION_CURSES[i - 1];
    return p.tier < c.tier || (p.tier === c.tier && cmpStr(p.id, c.id) < 0);
  })()), 'rows run tier 2, 3, 4, by id inside each tier');
  ok(EXPANSION_CURSES.every((c) => (c.tier <= 2
    ? c.test !== '' && wordCount(c.test) <= 8 : c.test === '')),
  'test is 1–8 words on tier 2 and empty on tiers 3–4');
  ok(!EXPANSION_CURSES.some((c) => c.tier === 1),
    'no Vol. 1 curse is tier 1 (no official removal line)');

  const KEYS = ['animal_habitat', 'commercial_airport', 'distance_gate', 'fruit_source',
    'historic_structure', 'museum', 'post_office', 'retail_shop', 'station_clearance',
    'water_or_coast'];
  ok(EXPANSION_CURSES.every((c) => c.predicateKey === null || KEYS.includes(c.predicateKey)),
    'every predicateKey is null or one of the ten known keys');
  same([...new Set(EXPANSION_CURSES.map((c) => c.predicateKey).filter(Boolean))].sort(cmpStr),
    KEYS, 'all ten keys are used');
  ok(!EXPANSION_CURSES.some((c) => ['grocery', 'shop'].includes(c.predicateKey)),
    'grocery and shop are no catalogue key: Pomologist and Bargain Hunter reach them only as '
    + 'fallbacks');
  ok(EXPANSION_CURSES.every((c) => c.pack === 'vol1' && typeof c.spending === 'boolean'
    && (c.minSeekers === 1 || c.minSeekers === 2)), 'pack, spending and minSeekers are well typed');
  same(sortedIds(EXPANSION_CURSES.filter((c) => c.spending)), SPENDING_IDS,
    'exactly two curses cost money');
  same(sortedIds(EXPANSION_CURSES.filter((c) => c.minSeekers === 2)), TWO_SEEKER_IDS,
    'exactly four curses need two seekers');
  same(sortedIds(EXPANSION_CURSES.filter((c) => c.tier === 3 && c.predicateKey === null)),
    UNMEASURED_IDS, 'the four tier-3 rows with no predicate are the unmeasured ones');
  eq(COUNT_IDS.length, 8, 'eight rows read an OpenStreetMap count');
  same(COUNT_IDS.slice().sort(cmpStr), ['archaeologist', 'bargain_hunter', 'curious_explorer',
    'grass_toucher', 'planespotter', 'pomologist', 'post_office', 'seabird'],
  'the eight count rows');
  ok(COUNT_IDS.every((id) => byId[id].tier === 3), 'every count row is tier 3');
  same(sortedIds(EXPANSION_CURSES.filter((c) => c.predicateKey === 'station_clearance')),
    CLEARANCE_IDS, 'only Hide-And-Seek-Ception reads the station clearance');
  ok(byId.hide_and_seek_ception.tier === 3 && byId.hide_and_seek_ception.minSeekers === 2,
    'Hide-And-Seek-Ception stays tier 3 and still needs two seekers');

  // Hide-And-Seek-Ception's distance: two printings, the shorter in metres.
  same(EXPANSION_STATION_CLEARANCE, { ft: 1000, m: 300 }, 'EXPANSION_STATION_CLEARANCE');
  ok(Object.isFrozen(EXPANSION_STATION_CLEARANCE), 'EXPANSION_STATION_CLEARANCE is frozen');
  eq(VOL1_STATION_CLEARANCE_M, 300, 'VOL1_STATION_CLEARANCE_M is the shorter printing');
  eq(VOL1_STATION_CLEARANCE_M, Math.min(EXPANSION_STATION_CLEARANCE.ft * 0.3048,
    EXPANSION_STATION_CLEARANCE.m), 'VOL1_STATION_CLEARANCE_M is min(1,000 ft, 300 m) in metres');
  eq(VOL1_CLEAR_GROUND_RARE_SHARE, 0.05, 'VOL1_CLEAR_GROUND_RARE_SHARE');

  // Distance gates.
  same(Object.keys(EXPANSION_DISTANCE_GATES).sort(cmpStr), GATE_IDS.slice().sort(cmpStr),
    'EXPANSION_DISTANCE_GATES keys are exactly the distance_gate rows');
  same(GATE_IDS.slice().sort(cmpStr), ['blind_wanderer', 'freewheeler', 'landline', 'plagued_word'],
    'the four gated curses');
  ok(!('long_shot' in EXPANSION_DISTANCE_GATES), 'Long Shot is not gated: its distance is a maximum');
  same(EXPANSION_DISTANCE_GATES, {
    blind_wanderer: { mi: [2, 6, 20], km: [4, 12, 30] },
    freewheeler: { mi: [2, 5, 50], km: [4, 8, 80] },
    landline: { mi: [2, 5, 50], km: [4, 8, 80] },
    plagued_word: { mi: [1, 3, 25], km: [2, 6, 40] },
  }, 'the gate distances, both printings, small / medium / large');
  ok(Object.isFrozen(EXPANSION_DISTANCE_GATES) && Object.values(EXPANSION_DISTANCE_GATES)
    .every((g) => Object.isFrozen(g) && Object.isFrozen(g.mi) && Object.isFrozen(g.km)),
  'the gate table is frozen all the way down');
  eq(VOL1_GATE_RARE_SHARE, 0.7, 'VOL1_GATE_RARE_SHARE');

  // Wording: our paraphrase of the deciding condition, never the card.
  eq(byId.pomologist.removalRule, 'The seekers have to find the same kind of fruit. Places '
    + 'that sell fresh fruit are the signal, and nothing has to be bought.',
  'Pomologist\'s removal rule names no single source (the fruit layer or the grocery fallback)');
  ok(!/market|fruit tree/i.test(byId.pomologist.removalRule),
    'Pomologist mentions neither markets nor fruit trees');
  ok(['post_office', 'archaeologist', 'hide_and_seek_ception']
    .every((id) => !/not in the map files|not tested/i.test(byId[id].removalRule)),
  'Post Office, Archaeologist and Hide-And-Seek-Ception no longer say they are unmeasured');
  ok(byId.okaihau_express.removalRule === '' && byId.okaihau_express.test === '',
    'Okaihau Express carries no words at all (no lyric can leak)');
  ok(EXPANSION_CURSES.every((c) => !/["“”]/.test(`${c.removalRule}${c.test}`)),
    'no removal rule or test quotes anything');

  // EXPANSION_DECK.
  const D = EXPANSION_DECK;
  same(Object.keys(D), ['pack', 'label', 'short', 'base', 'added', 'pool', 'poolCurseShare',
    'rulebookShare', 'curseSources', 'twinCurseIds', 'percentBonuses', 'powerups', 'baseHand',
    'handLimitLifters', 'timeTrap', 'unsettledCurseIds', 'unsettledAboveSmall'],
  'EXPANSION_DECK has exactly the spec\'s keys');
  const deepFrozen = (o) => o === null || typeof o !== 'object'
    || (Object.isFrozen(o) && Object.values(o).every(deepFrozen));
  ok(deepFrozen(D), 'EXPANSION_DECK is frozen all the way down');
  ok(D.pack === 'vol1' && D.label === 'Expansion Pack Vol. 1' && D.short === 'Vol. 1',
    'pack, label and short name');
  eq(D.base.timeBonus + D.base.powerup + D.base.curse, D.base.total, 'base types add to base.total');
  eq(D.added.curse + D.added.timeBonusFixed + D.added.timeBonusPercent + D.added.timeTrap
    + D.added.powerup + D.added.nothing, D.added.total, 'added types add to added.total');
  eq(D.base.curse, CURSES.length, 'base.curse is the base curse deck');
  eq(D.added.curse, EXPANSION_CURSES.length, 'added.curse is the pack\'s curse list');
  eq(D.curseSources.official + D.curseSources.community, D.added.curse,
    'official plus community sources cover every Vol. 1 curse');
  ok(D.pool.total === D.base.total + D.added.total && D.pool.total === 180,
    'pool.total is base plus added, 180');
  ok(D.pool.curse === D.base.curse + D.added.curse && D.pool.curse === 74,
    'pool.curse is base plus added, 74');
  eq(D.poolCurseShare, D.pool.curse / D.pool.total, 'poolCurseShare is data, not a renderer division');
  eq(pct(D.poolCurseShare, 0), '41%', 'poolCurseShare prints as 41%');
  same(D.rulebookShare, { timeBonus: 0.5, powerup: 0.25, curse: 0.25 }, 'the rulebook\'s 50/25/25');
  eq(D.powerups.reduce((s, p) => s + p.count, 0), D.added.powerup, 'powerup counts add up');
  eq(D.percentBonuses.reduce((s, p) => s + p.count, 0), D.added.timeBonusPercent,
    'percentage-bonus counts add up');
  eq(D.timeTrap.count, D.added.timeTrap, 'timeTrap.count is added.timeTrap');
  const draw2 = D.powerups.find((p) => p.key === 'draw2_expand2');
  ok(draw2 && draw2.expandBy === 2 && draw2.name === 'Draw 2, Expand 2',
    'Draw 2, Expand 2 raises the hand limit by 2');
  ok(D.baseHand.limit === 6 && D.baseHand.expandBy === 1
    && D.baseHand.expandName === 'Draw 1, Expand 1',
    'the base hand: six cards, Draw 1, Expand 1 adds one');
  const twins = D.twinCurseIds;
  ok(twins.length === 14 && new Set(twins).size === 14
    && twins.every((id, i) => i === 0 || cmpStr(twins[i - 1], id) < 0),
  'twinCurseIds: 14, sorted, unique');
  ok(twins.every((id) => ids.includes(id))
    && Object.keys(EXPANSION_DISTANCE_GATES).every((id) => twins.includes(id)),
  'every twin is a Vol. 1 curse, and every gated curse is a twin');
  same(D.unsettledCurseIds.slice().sort(cmpStr),
    ['express_route', 'five_minute_king', 'untethered_spirit'], 'the three unsettled costs');
  same(D.unsettledAboveSmall, ['express_route'], 'only Express Route is settled in a Small game');
  ok(D.unsettledAboveSmall.every((id) => D.unsettledCurseIds.includes(id)),
    'unsettledAboveSmall is a subset of unsettledCurseIds');
  same(D.handLimitLifters.slice().sort(cmpStr), ['open_mind', 'sniper'], 'the hand-limit lifters');
  ok([...D.unsettledCurseIds, ...D.handLimitLifters].every((id) => ids.includes(id)),
    'unsettled and lifter ids are Vol. 1 curses');

  // EXPANSION_INTERPRETATIONS.
  const iIds = EXPANSION_INTERPRETATIONS.map((r) => r.id);
  same(iIds.slice().sort(cmpStr), ['vol1_counts_warn_only', 'vol1_distance_gates', 'vol1_full_pool',
    'vol1_sources', 'vol1_spending_curses', 'vol1_station_clearance', 'vol1_tiers_are_our_call',
    'vol1_trap_details', 'vol1_two_seekers_reading', 'vol1_unsettled_costs'],
  'the ten Vol. 1 interpretations');
  ok(Object.isFrozen(EXPANSION_INTERPRETATIONS)
    && EXPANSION_INTERPRETATIONS.every((r) => Object.isFrozen(r)), 'they are frozen');
  eq(new Set(iIds).size, iIds.length, 'interpretation ids are unique');
  const RULE_IDS = ['hand_limit', 'no_spending_toggle', 'vol1_deck_mix', 'vol1_percent_bonuses',
    'vol1_time_traps', 'vol1_two_seekers', 'vol1_unsettled_cards'];
  const baseInterp = new Set(INTERPRETATIONS.map((r) => r.id));
  ok(iIds.every((id) => !baseInterp.has(id) && !RULE_IDS.includes(id) && !ids.includes(id)
    && !CURSES.some((c) => c.id === id) && !QUESTIONS.some((q) => q.id === id)),
  'interpretation ids collide with no base interpretation, house rule, curse or question');
  const baseKeys = new Set(INTERPRETATIONS.flatMap((r) => Object.keys(r)));
  ok(EXPANSION_INTERPRETATIONS.every((r) => Object.keys(r).every((k) => baseKeys.has(k))),
    'the rows have the base interpretation row shape');
  ok(EXPANSION_INTERPRETATIONS.every((r) => typeof r.lead === 'string' && r.lead !== ''
    && wordCount(r.lead) <= 6 && !r.lead.endsWith('.')), 'each lead is 1–6 words, no trailing period');
  ok(EXPANSION_INTERPRETATIONS.every((r) => typeof r.text === 'string' && r.text.length > 0
    && Array.isArray(r.affects) && r.affects.length > 0
    && r.affects.every((a) => typeof a === 'string' && a !== '')), 'text and affects are filled');
  ok(EXPANSION_INTERPRETATIONS
    .every((r) => (r.lead.match(/\d+/g) || []).every((d) => r.text.includes(d))),
    'every digit run in a lead appears in its text');
  const textOf = (id) => (EXPANSION_INTERPRETATIONS.find((r) => r.id === id) || {}).text || '';
  ok([D.curseSources.official, D.added.curse, D.curseSources.community, D.added.total]
    .every((v) => textOf('vol1_sources').includes(String(v))), 'vol1_sources quotes 30, 50, 20 and 80');
  ok([D.added.total, D.base.total, D.pool.total, twins.length]
    .every((v) => textOf('vol1_full_pool').includes(String(v))),
  'vol1_full_pool quotes 80, 100, 180 and 14');
  ok(textOf('vol1_distance_gates').includes(String(VOL1_GATE_RARE_SHARE)),
    'vol1_distance_gates quotes the 0.7 threshold');
  ok(['300', '1,000', String(VOL1_CLEAR_GROUND_RARE_SHARE)]
    .every((s) => textOf('vol1_station_clearance').includes(s)),
  'vol1_station_clearance quotes 300, 1,000 and the 0.05 threshold');
}

// ── 2 · the geodata gate ──────────────────────────────────────────────────────

/**
 * A world that answers from memory. `layers` maps a world-file key to a count: 0 is a
 * manifest entry with no file (a genuine zero), n > 0 a memoised reader whose search
 * returns n hits, and 'reject' a listed layer whose reader fails (a dead file). Every
 * search is tallied, in total and per layer, so a run that reads more is caught.
 * `partial` stamps the manifest as a --only build.
 */
function stubWorld(layers, { partial = false } = {}) {
  const manifest = { layers: {} };
  if (partial) manifest.partial = true;
  const readers = new Map();
  const calls = { search: 0, byKey: {} };
  for (const [key, n] of Object.entries(layers)) {
    if (n === 0) {
      manifest.layers[key] = { features: 0 };
      continue;
    }
    manifest.layers[key] = { path: `${key}.fgb`, features: n === 'reject' ? 1 : n };
    readers.set(key, {
      search: async () => {
        calls.search++;
        calls.byKey[key] = (calls.byKey[key] || 0) + 1;
        if (n === 'reject') throw new Error(`stub: ${key}.fgb answered 404`);
        return Array.from({ length: n }, (_, i) => i);
      },
    });
  }
  return { world: { manifest, readers, baseUrl: 'stub://world' }, calls };
}

const stubGeo = (counts) => ({ counts: { ...counts }, pois: {}, admin: { countryCode: null } });
const GEO_COUNTS = Object.freeze({
  shop: 4, grocery: 0, newsagent: 3, museum: 2, commercial_airport: 0, coastline: 1,
});
const LAYERS = Object.freeze({ curse_water: 2, curse_animal_habitat: 0 });
/** LAYERS plus the four Vol. 1 layers: fruit 3, historic path-less (0), post 2, retail 5. */
const VOL1_LAYERS = Object.freeze({
  ...LAYERS, curse_fruit_source: 3, curse_historic_structure: 0, curse_post_office: 2,
  curse_retail_shop: 5,
});

/** curseCounts with its log lines and the sources map captured. */
async function countsOf(stub, geoCounts, hooks = {}) {
  const lines = [];
  const sources = {};
  const counts = await curseCounts(stub.world, DOT, stubGeo(geoCounts), {
    log: (level, message) => lines.push(`${level}: ${message}`), sources, ...hooks,
  });
  return { counts, lines, sources };
}

/** `a` minus `b` as multisets, in `a`'s order. */
function linesAdded(a, b) {
  const left = new Map();
  for (const l of b) left.set(l, (left.get(l) || 0) + 1);
  return a.filter((l) => {
    const n = left.get(l) || 0;
    if (n > 0) { left.set(l, n - 1); return false; }
    return true;
  });
}

/**
 * Per-key value sets an OGR SQL `where` names: `{key: {in, notIn, exists}}`, from its
 * `IN (...)` and `NOT IN (...)` lists, `= '...'` literals and `IS NOT NULL` terms.
 */
function whereValues(where) {
  const out = {};
  const slot = (k) => (out[k] ??= { in: new Set(), notIn: new Set(), exists: false });
  const literals = (s) => [...s.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, '\''));
  for (const m of where.matchAll(/"?([A-Za-z_][\w:]*)"?\s+(NOT\s+)?IN\s*\(([^)]*)\)/g)) {
    for (const v of literals(m[3])) slot(m[1])[m[2] ? 'notIn' : 'in'].add(v);
  }
  for (const m of where.matchAll(/"?([A-Za-z_][\w:]*)"?\s*=\s*'((?:[^']|'')*)'/g)) {
    slot(m[1]).in.add(m[2].replace(/''/g, '\''));
  }
  for (const m of where.matchAll(/"?([A-Za-z_][\w:]*)"?\s+IS\s+NOT\s+NULL/g)) slot(m[1]).exists = true;
  return out;
}

/**
 * The same sets from an Overpass QL selector: `["k"]` is existence, `["k"="v"]` one
 * value, `["k"~"^(a|b)$"]` its alternations and `["k"!~"^(a|b)$"]` the excluded ones.
 */
function selectorValues(selector) {
  const out = {};
  const slot = (k) => (out[k] ??= { in: new Set(), notIn: new Set(), exists: false });
  for (const m of selector.matchAll(/\["([^"]+)"(?:(=|~|!~)"([^"]*)")?\]/g)) {
    const [, key, op, value] = m;
    if (op === undefined) {
      slot(key).exists = true;
    } else if (op === '=') {
      slot(key).in.add(value);
    } else {
      const alt = /^\^\((.*)\)\$$/.exec(value);
      for (const v of alt ? alt[1].split('|') : [value]) slot(key)[op === '~' ? 'in' : 'notIn'].add(v);
    }
  }
  return out;
}

/** A value-set map as plain sorted data, for `same`. */
const plainValues = (sets) => Object.fromEntries(Object.keys(sets).sort(cmpStr).map((k) => [k, {
  in: [...sets[k].in].sort(cmpStr), notIn: [...sets[k].notIn].sort(cmpStr), exists: sets[k].exists,
}]));

async function testGeodata(head) {
  section('2 · the geodata gate (a stub world)');
  const countIds = COUNT_IDS.slice().sort(cmpStr);
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  // The tables.
  same(EXPANSION_CURSE_PREDICATE_MAP.map(([id]) => id), countIds,
    'EXPANSION_CURSE_PREDICATE_MAP covers exactly the eight count rows, sorted by id');
  ok(EXPANSION_CURSE_PREDICATE_MAP.every(([id, p]) => (EXPANSION_CURSES.find((c) => c.id === id) || {})
    .predicateKey === p), 'each map row names its catalogue row\'s predicateKey');
  const catKeys = new Set(GEO_CATEGORIES.map((c) => c.key));
  ok(EXPANSION_CURSE_FROM_CATEGORY.every((k) => catKeys.has(k)),
    'every category-backed Vol. 1 predicate is an existing GEO_CATEGORIES key');
  const worldPreds = CURSE_WORLD_LAYERS.map(([p]) => p);
  ok(EXPANSION_CURSE_SUMS.every(([, rawKey, countsKey]) => worldPreds.includes(rawKey)
    && catKeys.has(countsKey)), 'each sum reads a base curse layer and an existing category');
  // Restated here, not read from the table under test: the pack's four layers.
  same(EXPANSION_CURSE_WORLD_LAYERS, [['fruit_source', 'curse_fruit_source'],
    ['historic_structure', 'curse_historic_structure'], ['post_office', 'curse_post_office'],
    ['retail_shop', 'curse_retail_shop']], 'EXPANSION_CURSE_WORLD_LAYERS, sorted by predicate');
  same(EXPANSION_CURSE_FALLBACKS, [['fruit_source', 'grocery'], ['retail_shop', 'shop']],
    'EXPANSION_CURSE_FALLBACKS: fruit falls back to grocery, retail to shop');
  const basePreds = new Set(CURSE_PREDICATE_MAP.map(([, p]) => p));
  const vol1Preds = new Set([...EXPANSION_CURSE_FROM_CATEGORY,
    ...EXPANSION_CURSE_SUMS.map(([p]) => p)]);
  const layerPreds = new Set(EXPANSION_CURSE_WORLD_LAYERS.map(([p]) => p));
  ok(EXPANSION_CURSE_PREDICATE_MAP.every(([, p]) => basePreds.has(p) || vol1Preds.has(p)
    || layerPreds.has(p)),
  'every Vol. 1 predicate is a base predicate, a category or sum built from data in hand, '
    + 'or a Vol. 1 world layer');
  ok(EXPANSION_CURSE_FALLBACKS.every(([p, fb]) => layerPreds.has(p) && basePreds.has(fb)),
    'each fallback is a Vol. 1 layer predicate falling back to a base predicate');
  ok(EXPANSION_CURSE_WORLD_LAYERS.every(([, layer]) => !catKeys.has(layer)
    && !CURSE_WORLD_LAYERS.some(([, l]) => l === layer)),
  'no Vol. 1 layer key is a category or a base curse layer (no new GEO_CATEGORIES entry)');
  same(EXPANSION_CURSE_PREDICATE_SELECTORS.map(([k]) => k), [...vol1Preds].sort(cmpStr),
    'data-in-hand selectors exist for the three new data-in-hand keys only');
  same(EXPANSION_CURSE_LAYER_SELECTORS.map(([k]) => k), EXPANSION_CURSE_WORLD_LAYERS.map(([p]) => p),
    'EXPANSION_CURSE_LAYER_SELECTORS is keyed and ordered like EXPANSION_CURSE_WORLD_LAYERS');
  ok(EXPANSION_CURSE_PREDICATE_SELECTORS.concat(EXPANSION_CURSE_LAYER_SELECTORS)
    .every(([, s]) => typeof s === 'string' && s.includes('{{bbox}}')),
  'each selector is Overpass QL over {{bbox}}');
  ok(!CURSE_PREDICATE_MAP.some(([id]) => EXPANSION_CURSES.some((c) => c.id === id))
    && !CURSE_PREDICATE_SELECTORS.some(([k]) => vol1Preds.has(k) || layerPreds.has(k)),
  'no base curse table gained a Vol. 1 row');

  // PARITY: each layer's selector names exactly the values its build-table `where` reads.
  let table = null;
  try {
    table = JSON.parse(readFileSync(new URL('./osm-world/categories.json', import.meta.url), 'utf8'));
  } catch (err) {
    ok(false, `tools/osm-world/categories.json is readable (${err && err.message})`);
  }
  if (table) {
    const curseLayers = Object.fromEntries(table.curse_layers.map((e) => [e.key, e]));
    const selectorOf = Object.fromEntries(EXPANSION_CURSE_LAYER_SELECTORS);
    for (const [p, layer] of EXPANSION_CURSE_WORLD_LAYERS) {
      const entry = curseLayers[layer];
      ok(entry !== undefined && entry.count_only === true,
        `categories.json carries ${layer} as a count_only curse layer`);
      if (!entry) continue;
      const fromWhere = plainValues(whereValues(entry.where));
      same(plainValues(selectorValues(selectorOf[p])), fromWhere,
        `${p}: the selector names exactly the values of ${layer}'s where`);
      ok(Object.keys(fromWhere).length > 0
        && Object.keys(fromWhere).every((k) => ['shop', 'amenity', 'historic', 'post_office']
          .includes(k)), `${layer}'s where reads only shop, amenity, historic or post_office`);
    }
    const historic = whereValues((curseLayers.curse_historic_structure || { where: '' }).where);
    const retail = whereValues((curseLayers.curse_retail_shop || { where: '' }).where);
    ok(historic.historic !== undefined && historic.historic.in.size === 58
      && historic.historic.in.has('heritage') && historic.historic.in.has('stone'),
    'the historic allowlist is 58 values, heritage and stone among them');
    ok(retail.shop !== undefined && retail.shop.exists && retail.shop.notIn.size === 33
      && !retail.shop.notIn.has('energy') && !retail.shop.notIn.has('telecommunication'),
    'the retail denylist is 33 service values; energy and telecommunication are kept');
  }

  // curseCounts, OFF.
  const offStub = stubWorld(LAYERS);
  const offRun = await countsOf(offStub, GEO_COUNTS);
  const off = offRun.counts;
  same(Object.keys(off).sort(cmpStr), ['bird_guide', 'egg_partner', 'impressionable_consumer',
    'lemon_phylactery', 'ransom_note', 'water_weight', 'zoologist'], 'OFF answers the base keys only');
  ok(!Object.keys(off).some((id) => EXPANSION_CURSES.some((c) => c.id === id)),
    'OFF answers no Vol. 1 curse');
  same(offRun.sources, {}, 'OFF fills no sources');
  for (const loose of [1, 'true', 'yes']) {
    const s = stubWorld(VOL1_LAYERS);
    const r = await countsOf(s, GEO_COUNTS, { expansionVol1: loose });
    ok(JSON.stringify(r.counts) === JSON.stringify(off) && JSON.stringify(r.sources) === '{}'
      && s.calls.search === offStub.calls.search,
    `hooks.expansionVol1 = ${JSON.stringify(loose)} is OFF (only true opens the gate)`);
  }
  // OFF reads none of the four Vol. 1 layers, even where the manifest lists them.
  const offAll = stubWorld(VOL1_LAYERS);
  const offAllRun = await countsOf(offAll, GEO_COUNTS);
  ok(JSON.stringify(offAllRun.counts) === JSON.stringify(off)
    && EXPANSION_CURSE_WORLD_LAYERS.every(([, layer]) => !offAll.calls.byKey[layer])
    && offAll.calls.search === offStub.calls.search,
  'OFF on a world listing the Vol. 1 layers: zero searches on them, the same keys and order');
  same(offAllRun.lines, offRun.lines, 'OFF logs nothing about the Vol. 1 layers');

  // curseCounts, ON, on a world WITHOUT the Vol. 1 layers (every world merged before them).
  const onStub = stubWorld(LAYERS);
  const onRun = await countsOf(onStub, GEO_COUNTS, { expansionVol1: true });
  const on = onRun.counts;
  ok(Object.keys(off).every((k) => on[k] === off[k]), 'ON leaves every base key as OFF had it');
  same(Object.fromEntries(countIds.filter((id) => has(on, id)).map((id) => [id, on[id]])), {
    bargain_hunter: 4, curious_explorer: 2, grass_toucher: 0, planespotter: 0, pomologist: 0,
    seabird: 3,
  }, 'ON, no Vol. 1 layers: six rows, with Bargain Hunter on every shop and Pomologist on '
    + 'groceries');
  ok(!has(on, 'archaeologist') && !has(on, 'post_office'),
    'ON, no Vol. 1 layers: Post Office and Archaeologist are not answered');
  eq(Object.keys(on).length, Object.keys(off).length + 6, 'ON adds exactly six keys');
  eq(onStub.calls.search, offStub.calls.search, 'ON makes no range request OFF does not');
  same(onRun.sources, {
    archaeologist: null, bargain_hunter: 'shop', curious_explorer: 'museum',
    grass_toucher: 'animal_habitat', planespotter: 'commercial_airport', pomologist: 'grocery',
    post_office: null, seabird: 'water_or_coast',
  }, 'ON, no Vol. 1 layers: sources name the fallbacks, and null for the two with no stand-in');
  same(linesAdded(onRun.lines, offRun.lines), EXPANSION_CURSE_WORLD_LAYERS
    .map(([p, layer]) => `warn: curse predicate ${p}: no ${layer} layer in the manifest`),
  'ON, no Vol. 1 layers: one warn line per missing layer, in table order, and nothing else');

  // ON on a world that lists them: historic path-less (a genuine 0), the others read.
  const allStub = stubWorld(VOL1_LAYERS);
  const allRun = await countsOf(allStub, GEO_COUNTS, { expansionVol1: true });
  same(Object.fromEntries(countIds.map((id) => [id, allRun.counts[id]])), {
    archaeologist: 0, bargain_hunter: 5, curious_explorer: 2, grass_toucher: 0,
    planespotter: 0, pomologist: 3, post_office: 2, seabird: 3,
  }, 'ON with the Vol. 1 layers: all eight rows, four from their own layers');
  same(allRun.sources, {
    archaeologist: 'historic_structure', bargain_hunter: 'retail_shop',
    curious_explorer: 'museum', grass_toucher: 'animal_habitat',
    planespotter: 'commercial_airport', pomologist: 'fruit_source', post_office: 'post_office',
    seabird: 'water_or_coast',
  }, 'ON with the Vol. 1 layers: sources name the four layer predicates');
  eq(allStub.calls.search, offStub.calls.search + 3,
    'ON with the Vol. 1 layers: one search per present layer, none for the path-less one');
  same(linesAdded(allRun.lines, offRun.lines), [], 'ON with the Vol. 1 layers: no new log line');
  ok(Object.keys(off).every((k) => allRun.counts[k] === off[k]),
    'ON with the Vol. 1 layers: every base key as OFF had it');
  const noSources = await curseCounts(stubWorld(VOL1_LAYERS).world, DOT, stubGeo(GEO_COUNTS),
    { expansionVol1: true });
  same(noSources, allRun.counts, 'hooks.sources omitted: the same counts');

  // A dead Vol. 1 layer costs only its own predicate, which falls back where it can.
  const deadRetail = await countsOf(stubWorld({ ...VOL1_LAYERS, curse_retail_shop: 'reject' }),
    GEO_COUNTS, { expansionVol1: true });
  ok(deadRetail.counts.bargain_hunter === 4 && deadRetail.sources.bargain_hunter === 'shop',
    'a rejecting curse_retail_shop: Bargain Hunter falls back to every shop (4)');
  ok(deadRetail.counts.pomologist === 3 && deadRetail.counts.post_office === 2
    && deadRetail.counts.archaeologist === 0,
  'a rejecting curse_retail_shop: the other Vol. 1 layers are still read');
  eq(deadRetail.lines.filter((l) => /^warn: /.test(l) && l.includes('curse_retail_shop')).length, 1,
    'a rejecting curse_retail_shop: one warn line names the layer');
  const deadPost = await countsOf(stubWorld({ ...VOL1_LAYERS, curse_post_office: 'reject' }),
    GEO_COUNTS, { expansionVol1: true });
  ok(!has(deadPost.counts, 'post_office') && !has(deadPost.sources, 'post_office'),
    'a rejecting curse_post_office: Post Office unanswered and no source key (no stand-in)');

  // A partial manifest (a --only build) without the layers: absent is "not built".
  const partialOff = await countsOf(stubWorld(LAYERS, { partial: true }), GEO_COUNTS);
  const partialOn = await countsOf(stubWorld(LAYERS, { partial: true }), GEO_COUNTS,
    { expansionVol1: true });
  ok(partialOn.sources.post_office === null && !has(partialOn.counts, 'post_office')
    && Object.keys(partialOff.counts).every((k) => partialOn.counts[k] === partialOff.counts[k])
    && JSON.stringify(partialOff.counts) === JSON.stringify(off),
  'a partial manifest without the Vol. 1 layers: Post Office source null, base untouched');

  // No grocery category and no fruit layer: no count, but the source still names the
  // fallback, so the row keeps the grocery words it had before the Vol. 1 layers.
  const noGrocery = { ...GEO_COUNTS };
  delete noGrocery.grocery;
  const ng = await countsOf(stubWorld(LAYERS), noGrocery, { expansionVol1: true });
  ok(!has(ng.counts, 'pomologist') && ng.sources.pomologist === 'grocery',
    'no grocery category and no fruit layer: Pomologist has no count, its source names grocery');
  const noShop = { ...GEO_COUNTS };
  delete noShop.shop;
  const ns = await countsOf(stubWorld(LAYERS), noShop, { expansionVol1: true });
  ok(!has(ns.counts, 'bargain_hunter') && ns.sources.bargain_hunter === 'shop',
    'no shop category and no retail layer: Bargain Hunter has no count, its source names shop');
  // A listed fruit layer that throws, with no grocery either: nothing answered, no source.
  const deadFruit = await countsOf(stubWorld({ ...VOL1_LAYERS, curse_fruit_source: 'reject' }),
    noGrocery, { expansionVol1: true });
  ok(!has(deadFruit.counts, 'pomologist') && !has(deadFruit.sources, 'pomologist'),
    'a rejecting curse_fruit_source and no grocery: Pomologist absent, no source key');

  // Absent is not zero.
  const noCoast = { ...GEO_COUNTS };
  delete noCoast.coastline;
  const a = await curseCounts(stubWorld(LAYERS).world, DOT, stubGeo(noCoast), { expansionVol1: true });
  ok(!('seabird' in a), 'no coastline count: Seabird stays absent, not the water count alone');
  const b = await curseCounts(stubWorld({ curse_animal_habitat: 0 }).world, DOT, stubGeo(GEO_COUNTS),
    { expansionVol1: true });
  ok(!('seabird' in b) && !('water_weight' in b), 'no water layer: Seabird stays absent');
  const noCat = { ...GEO_COUNTS };
  delete noCat.museum;
  delete noCat.commercial_airport;
  const c = await curseCounts(stubWorld(LAYERS).world, DOT, stubGeo(noCat), { expansionVol1: true });
  ok(!('curious_explorer' in c) && !('planespotter' in c),
    'no museum or airport category: their rows stay absent');

  if (head) {
    const h = await head.geodata.curseCounts(stubWorld(LAYERS).world, DOT, stubGeo(GEO_COUNTS), {});
    same(off, h, 'OFF curseCounts is HEAD\'s, key order included');
    const hAll = await head.geodata.curseCounts(stubWorld(VOL1_LAYERS).world, DOT,
      stubGeo(GEO_COUNTS), {});
    same(offAllRun.counts, hAll, 'OFF on a world listing the Vol. 1 layers is HEAD\'s OFF');
    const hOn = await head.geodata.curseCounts(stubWorld(LAYERS).world, DOT, stubGeo(GEO_COUNTS),
      { expansionVol1: true });
    same(on, hOn, 'ON on a world without the Vol. 1 layers is HEAD\'s ON, key order included');
    same(GEO_CATEGORIES, head.geodata.GEO_CATEGORIES, 'GEO_CATEGORIES is HEAD\'s (no new category)');
    same([CURSE_PREDICATE_MAP, CURSE_PREDICATE_SELECTORS, CURSE_WORLD_LAYERS, CURSE_FROM_CATEGORY,
      CURSE_FROM_DENSITY, CURSE_CATEGORY_ALIASES],
    [head.geodata.CURSE_PREDICATE_MAP, head.geodata.CURSE_PREDICATE_SELECTORS,
      head.geodata.CURSE_WORLD_LAYERS, head.geodata.CURSE_FROM_CATEGORY,
      head.geodata.CURSE_FROM_DENSITY, head.geodata.CURSE_CATEGORY_ALIASES],
    'the base curse tables are HEAD\'s');
  } else {
    skip('OFF and pre-rebuild ON curseCounts and the base tables against HEAD (pass --head <dir>)');
  }
}

// ── 3 · the audit ─────────────────────────────────────────────────────────────

function testAuditShape() {
  section('3a · auditExpansionCurses: shape');
  const size = sizeOf('medium');
  const geo = geoOf();
  const metrics = { diameterM: 20000 };
  const rows = audit(size, geo, metrics);
  const base = auditCurses(size, emptyGeoData(DOT), {}, null, null);

  eq(rows.length, 50, '50 rows');
  same(rows.map((r) => r.id), EXPANSION_CURSES.map((c) => c.id), 'in EXPANSION_CURSES order');
  ok(rows.every((r, i) => r.name === EXPANSION_CURSES[i].name && r.tier === EXPANSION_CURSES[i].tier),
    'names and tiers are the catalogue\'s');
  const baseKeys = Object.keys(base[0]).sort(cmpStr);
  const extra = ['pack', 'spending', 'unmeasured', 'unsettled'];
  same(Object.keys(rows[0]).sort(cmpStr), baseKeys.concat(extra).sort(cmpStr),
    'a row is a base CurseAudit plus pack, spending, unmeasured and unsettled');
  const allKeys = baseKeys.concat(extra).sort(cmpStr).join();
  ok(rows.every((r) => Object.keys(r).sort(cmpStr).join() === allKeys),
    'every row has the same keys');
  ok(base.every((r) => extra.every((k) => !(k in r))), 'base auditCurses rows gain no field');
  ok(rows.every((r) => r.pack === 'vol1' && typeof r.spending === 'boolean'
    && typeof r.unmeasured === 'boolean' && typeof r.unsettled === 'boolean'),
  'the four extras are typed');
  ok(rows.every((r) => r.why === explainText(r.explain.lead, r.explain.detail)),
    'why is explainText(lead, detail)');
  ok(rows.every((r) => ['keep', 'warn', 'remove'].includes(r.action)), 'no row is player-choice');
  ok(rows.every((r) => r.degrade === null
    || Object.prototype.hasOwnProperty.call(DEGRADE_KIND, r.degrade)),
    'every degrade is a DEGRADE_KIND code');
  ok(rows.every((r) => explainHolds(r.explain.lead, r.facts, r.why)),
    'Explain rule: every number in a lead or fact is in why');

  // interpId: the catalogue flags decide the link, and the row is in its `affects`.
  const interp = Object.fromEntries(EXPANSION_INTERPRETATIONS.map((r) => [r.id, r]));
  ok(rows.every((r) => r.interpId === null || (interp[r.interpId]
    && interp[r.interpId].affects.includes(r.id))),
  'every interpId names a Vol. 1 interpretation that lists the curse');
  const cat = Object.fromEntries(EXPANSION_CURSES.map((c) => [c.id, c]));
  ok(rows.every((r) => (r.interpId === 'vol1_distance_gates') === GATE_IDS.includes(r.id)
    && (r.interpId === 'vol1_counts_warn_only') === (COUNT_IDS.includes(r.id) && !cat[r.id].spending)
    && (r.interpId === 'vol1_two_seekers_reading') === (cat[r.id].minSeekers === 2
      && !CLEARANCE_IDS.includes(r.id))
    && (r.interpId === 'vol1_station_clearance') === CLEARANCE_IDS.includes(r.id)
    && (r.interpId === 'vol1_spending_curses') === cat[r.id].spending
    && (r.interpId === 'vol1_unsettled_costs') === EXPANSION_DECK.unsettledCurseIds.includes(r.id)),
  'interpIds follow the gate, count, clearance, two-seeker, spending and unsettled flags');
  same(rows.filter((r) => r.interpId === 'vol1_tiers_are_our_call').map((r) => r.id),
    ['queue', 'quill', 'shrewd_critic'],
    'the unmeasured rows that are neither spending nor two-seeker link vol1_tiers_are_our_call');
  ok((interp.vol1_station_clearance || { affects: [] }).affects.includes('hide_and_seek_ception'),
    'vol1_station_clearance lists Hide-And-Seek-Ception');
  ok((interp.vol1_two_seekers_reading || { affects: [] }).affects.includes('hide_and_seek_ception'),
    'vol1_two_seekers_reading still lists Hide-And-Seek-Ception (the two-seeker fact stays)');

  // Predicate strings: a base key reuses the base row's words unchanged; with no known
  // source Pomologist and Bargain Hunter print their own layers' words, and on the
  // grocery and shop fallbacks the base rows' words.
  const basePred = Object.fromEntries(CURSES.map((c, i) => [c.predicateKey, base[i].predicate]));
  eq(rowOf(rows, 'grass_toucher').predicate, basePred.animal_habitat,
    'Grass-Toucher prints the base animal-habitat words');
  const fallback = audit(size, geoOf({ sources: { pomologist: 'grocery', bargain_hunter: 'shop' } }),
    metrics);
  ok(rowOf(fallback, 'pomologist').predicate === basePred.grocery
    && rowOf(fallback, 'bargain_hunter').predicate === basePred.shop,
  'on the grocery and shop fallbacks they print the base grocery and shop words');
  const own = audit(size, geoOf({
    sources: { pomologist: 'fruit_source', bargain_hunter: 'retail_shop' } }), metrics);
  ok(rowOf(rows, 'pomologist').predicate === rowOf(own, 'pomologist').predicate
    && rowOf(rows, 'bargain_hunter').predicate === rowOf(own, 'bargain_hunter').predicate,
  'with no source they print their own layers\' words, as on their own layers');
  ok(rowOf(own, 'pomologist').predicate !== basePred.grocery
    && /amenity=marketplace/.test(rowOf(own, 'pomologist').predicate)
    && rowOf(own, 'bargain_hunter').predicate !== basePred.shop
    && /except/.test(rowOf(own, 'bargain_hunter').predicate),
  'the fruit-seller and retail words differ from the base ones and say what they count');
  ok(rows.filter((r) => ['museum', 'commercial_airport', 'water_or_coast', 'fruit_source',
    'historic_structure', 'post_office', 'retail_shop'].includes(cat[r.id].predicateKey))
    .every((r) => r.predicate.startsWith('OSM: ')), 'the Vol. 1 OSM keys print OSM words');
  ok(rows.filter((r) => GATE_IDS.includes(r.id)).every((r) => r.predicate.startsWith('Geometry: ')),
    'gate rows print Geometry words');
  ok(rows.filter((r) => CLEARANCE_IDS.includes(r.id)).every((r) => r.predicate.startsWith('GTFS: ')),
    'the clearance row prints GTFS words');
  ok(rows.filter((r) => UNMEASURED_IDS.includes(r.id))
    .every((r) => r.predicate.startsWith('Not measured: ')),
    'unmeasured rows say what is not measured');
  ok(rows.filter((r) => r.tier === 4).every((r) => r.predicate === 'not map-contingent'),
    'tier-4 rows are not map-contingent');

  // Deterministic and pure.
  const geoBefore = JSON.stringify(geo);
  same(audit(size, geo, metrics), rows, 'two calls give the same rows');
  eq(JSON.stringify(geo), geoBefore, 'the geo argument is not mutated');
}

function testGates() {
  section('3b · auditExpansionCurses: the distance gates');
  for (const id of GATE_IDS) {
    const c = EXPANSION_CURSES.find((x) => x.id === id);
    for (const name of SIZES) {
      const size = sizeOf(name);
      const g = gateM(id, name);
      const text = GATE_TEXT[id][SIZE_INDEX[name]];
      const tag = `${id} ${name}`;
      const at = (reach) => rowOf(audit(size, geoOf(), { diameterM: diameterFor(reach, size) }), id);

      const rm = at(0.9 * g);
      ok(rm.action === 'remove' && rm.explain.lead === 'the map is too small to cast it'
        && rm.degrade === null && rm.count === null, `${tag}: a reach of 0.9 × the gate removes it`);
      ok(rm.facts.length === 3 && rm.facts[0].text === c.test && rm.facts[0].icon === 'filter'
        && rm.facts[1].text === `needs ${text}` && rm.facts[1].icon === 'ruler-horizontal'
        && rm.facts[1].variant === 'danger' && rm.facts[2].icon === 'arrows-left-right'
        && rm.facts[2].text.startsWith('map allows '), `${tag}: removal facts, needs ${text}`);
      const reachText = rm.facts[2].text.slice('map allows '.length);
      ok(rm.explain.detail.startsWith(c.removalRule)
        && rm.explain.detail.includes(`In a ${capWord(name)} game it needs ${text}`)
        && rm.explain.detail.includes(`more than the ${reachText} this map allows`),
      `${tag}: removal detail quotes the gate and the reach`);
      ok(reachText !== text, `${tag}: the two numbers of a removal differ (${text} vs ${reachText})`);

      const warn = at(1.2 * g);
      ok(warn.action === 'warn' && warn.explain.lead === 'castable only from opposite ends'
        && warn.facts[1].variant === 'warning' && warn.degrade === null,
      `${tag}: a reach of 1.2 × the gate warns`);
      ok(warn.explain.detail.includes(`most of the ${warn.facts[2].text.slice(11)} this map allows`),
        `${tag}: the warning detail quotes the reach`);
      const keep = at(2 * g);
      ok(keep.action === 'keep' && keep.explain.lead === '' && keep.facts[1].variant === 'neutral'
        && keep.explain.detail.includes(`allows up to ${keep.facts[2].text.slice(11)} between`),
      `${tag}: a reach of twice the gate keeps it`);
      const rare = g / VOL1_GATE_RARE_SHARE;
      eq(at(rare * 0.999).action, 'warn', `${tag}: just inside the 0.7 share warns`);
      eq(at(rare * 1.001).action, 'keep', `${tag}: just past the 0.7 share keeps`);

      // The strict comparison, exact: zone radius 0 and a dot box make reach === diameter.
      const flat = sizeOf(name, { zoneRadiusM: 0 });
      eq(rowOf(audit(flat, geoOf(), { diameterM: g }), id).action, 'warn',
        `${tag}: a reach exactly at the gate is not removed (strict >)`);
      eq(rowOf(audit(flat, geoOf(), { diameterM: g * (1 - 1e-9) }), id).action, 'remove',
        `${tag}: a hair under the gate is removed`);
    }
  }

  // The resolved gates and their units.
  for (const id of GATE_IDS) {
    const texts = SIZES.map((name) => {
      const row = rowOf(audit(sizeOf(name), geoOf(), { diameterM: 1e7 }), id);
      return row.facts[1].text.slice('needs '.length);
    });
    same(texts, GATE_TEXT[id], `${id}: gates print ${GATE_TEXT[id].join(' / ')}`);
  }

  // The shorter twin decides: each reach sits between the two printings.
  for (const [id, name, reach] of [['freewheeler', 'medium', 8020], ['landline', 'medium', 8020],
    ['blind_wanderer', 'medium', 10000], ['blind_wanderer', 'large', 31000],
    ['plagued_word', 'large', 40100], ['freewheeler', 'large', 80200]]) {
    const row = rowOf(audit(sizeOf(name, { zoneRadiusM: 0 }), geoOf(), { diameterM: reach }), id);
    eq(row.action, 'warn',
      `${id} ${name}: a reach between the printings is not removed (shorter twin)`);
  }

  // The reach is the larger of diameter + 2r and the box diagonal + r, printed in the gate's unit.
  const med = sizeOf('medium');
  const diag = haversineM(WIDE[0], WIDE[1], WIDE[2], WIDE[3]);
  const wide = rowOf(audit(med, geoOf({ bbox: WIDE }), { diameterM: 100 }), 'blind_wanderer');
  ok(wide.action === 'keep' && wide.facts[2].text === `map allows ${miles(diag + med.zoneRadiusM)}`,
    `a wide border box lifts the reach to its diagonal + r (${wide.facts[2].text})`);
  const narrow = rowOf(audit(med, geoOf(), { diameterM: 100 }), 'blind_wanderer');
  eq(narrow.action, 'remove', 'the same diameter on a dot box removes it');
  const wideKm = rowOf(audit(med, geoOf({ bbox: WIDE }), { diameterM: 100 }), 'freewheeler');
  eq(wideKm.facts[2].text, `map allows ${km(diag + med.zoneRadiusM, 1)}`,
    'a kilometre gate prints the reach in kilometres');
  const viaD = rowOf(audit(med, geoOf(), { diameterM: 20000 }), 'blind_wanderer');
  eq(viaD.facts[2].text, `map allows ${miles(20000 + 2 * med.zoneRadiusM)}`,
    'on a dot box the reach is diameter + 2 × zone radius');

  // A removal never prints the same number twice, unless it cannot help it.
  const flatSmall = sizeOf('small', { zoneRadiusM: 0 });
  const fine = rowOf(audit(flatSmall, geoOf(), { diameterM: 3217 }), 'blind_wanderer');
  ok(fine.action === 'remove' && fine.facts[2].text === 'map allows 1.999 mi'
    && fine.explain.detail.includes('more than the 1.999 mi'),
  'a removal whose reach rounds to the gate prints one more decimal (2 mi vs 1.999 mi)');
  const tie = rowOf(audit(flatSmall, geoOf(), { diameterM: 3218.5 }), 'blind_wanderer');
  ok(tie.action === 'remove' && tie.facts[2].text === 'map allows 2 mi',
    'still equal at that precision: removed, and both print 2 mi (the documented rare case)');
  const flatLarge = sizeOf('large', { zoneRadiusM: 0 });
  eq(rowOf(audit(flatLarge, geoOf(), { diameterM: 79990 }), 'freewheeler').facts[2].text,
    'map allows 79.99 km', 'the kilometre form gains a decimal too (80 km vs 79.99 km)');
  eq(rowOf(audit(flatLarge, geoOf(), { diameterM: 70000 }), 'freewheeler').facts[2].text,
    'map allows 70.0 km', 'a clear kilometre removal prints the reach to one decimal');

  // Not evaluated: never a removal, whatever the diameter.
  const cases = [
    ['no border box', med, geoOf({ bbox: null }), { diameterM: 100 }],
    ['a NaN in the box', med, geoOf({ bbox: [43, -85.7, Number.NaN, -85.6] }), { diameterM: 100 }],
    ['a three-number box', med, geoOf({ bbox: [43, -85.7, 43.1] }), { diameterM: 100 }],
    ['a box of strings', med, geoOf({ bbox: ['43', '-85.7', '43.1', '-85.6'] }), { diameterM: 100 }],
    ['no metrics', med, geoOf(), null],
    ['a zero diameter', med, geoOf(), { diameterM: 0 }],
    ['no diameter', med, geoOf(), {}],
    ['an unknown size', sizeOf('medium', { name: 'huge' }), geoOf(), { diameterM: 100 }],
    ['a negative zone radius', sizeOf('medium', { zoneRadiusM: -1 }), geoOf(), { diameterM: 100 }],
    ['a NaN zone radius', sizeOf('medium', { zoneRadiusM: Number.NaN }), geoOf(), { diameterM: 100 }],
  ];
  for (const [label, size, geo, metrics] of cases) {
    const rows = audit(size, geo, metrics).filter((r) => GATE_IDS.includes(r.id));
    ok(rows.length === 4 && rows.every((r) => {
      const c = EXPANSION_CURSES.find((x) => x.id === r.id);
      return r.action === 'warn' && r.degrade === 'not_evaluated'
        && r.explain.lead === 'casting distance not checked'
        && r.explain.detail === `${c.removalRule} The map's width was not available on this run.`
        && r.facts.length === 1 && r.facts[0].text === c.test && r.count === null;
    }), `${label}: every gate warns, not_evaluated, no numbers`);
  }

  // Gates read no OSM: with the map files unavailable they still decide, with no degrade.
  const deadGeo = geoOf({ available: false, counts: { blind_wanderer: 0 } });
  const dead = audit(med, deadGeo, { diameterM: 100 })
    .filter((r) => GATE_IDS.includes(r.id));
  ok(dead.every((r) => r.action === 'remove' && r.degrade === null && r.count === null),
    'with geo unavailable the gates still decide from the diameter and the box, no OSM degrade');
  const counted = rowOf(audit(med, geoOf({ counts: { blind_wanderer: 0 } }), { diameterM: 1e7 }),
    'blind_wanderer');
  ok(counted.action === 'keep' && counted.count === null,
    'a stray count keyed by a gate id is ignored');
}

function testSignals(head) {
  section('3c · auditExpansionCurses: counts, unmeasured and static rows');
  const size = sizeOf('medium');
  const metrics = { diameterM: 1e7 };
  const zeros = Object.fromEntries(EXPANSION_CURSES.map((c) => [c.id, 0]));
  const fives = Object.fromEntries(EXPANSION_CURSES.map((c) => [c.id, 5]));
  const states = {
    zero: audit(size, geoOf({ counts: zeros }), metrics),
    some: audit(size, geoOf({ counts: fives }), metrics),
    absent: audit(size, geoOf({ counts: {} }), metrics),
    nullCounts: audit(size,
      geoOf({ counts: Object.fromEntries(COUNT_IDS.map((id) => [id, null])) }), metrics),
    unavailable: audit(size, geoOf({ available: false, counts: zeros }), metrics),
  };
  const pick = (rows, ids) => rows.filter((r) => ids.includes(r.id));
  const cat = Object.fromEntries(EXPANSION_CURSES.map((c) => [c.id, c]));
  const NOT_AVAILABLE = 'The count was not available on this run.';

  for (const id of COUNT_IDS) {
    const c = cat[id];
    const z = rowOf(states.zero, id);
    ok(z.action === 'warn' && z.count === 0 && z.explain.lead !== '' && z.degrade === null
      && z.explain.detail.startsWith(`${c.removalRule} `)
      && z.facts.some((f) => f.icon === 'circle-minus' && f.variant === 'warning'),
    `${id}: a zero count warns with its own lead (${JSON.stringify(z.explain.lead)})`);
    const s = rowOf(states.some, id);
    ok(s.action === 'keep' && s.count === 5 && s.explain.lead === ''
      && s.explain.detail === c.removalRule && s.degrade === null, `${id}: a positive count keeps it`);
    for (const key of ['absent', 'nullCounts']) {
      const n = rowOf(states[key], id);
      ok(n.action === 'keep' && n.count === null && n.degrade === 'osm_not_queried'
        && n.explain.detail === `${c.removalRule} ${NOT_AVAILABLE}`,
      `${id}: ${key === 'absent' ? 'an absent' : 'a null'} count keeps it, osm_not_queried`);
    }
    const u = rowOf(states.unavailable, id);
    ok(u.action === 'keep' && u.count === null && u.degrade === 'osm_unavailable',
      `${id}: with the map files unavailable it keeps, osm_unavailable, even beside a zero`);
  }
  ok(Object.values(states).every((rows) => pick(rows, COUNT_IDS).every((r) => r.action !== 'remove')),
    'no count row is ever removed');
  eq(rowOf(states.zero, 'planespotter').facts.find((f) => f.icon === 'circle-minus')?.text,
    'none inside the border', 'Planespotter says the airport may sit outside the border');
  ok(!/fruit tree/i.test(rowOf(states.zero, 'pomologist').why),
    'Pomologist\'s zero note mentions no fruit trees (markets are counted now)');
  ok(pick(states.zero, ['post_office']).every((r) => r.facts.some((f) => f.text === 'costs money')),
    'Post Office\'s zero still carries "costs money"');

  for (const [key, rows] of Object.entries(states)) {
    ok(pick(rows, UNMEASURED_IDS).every((r) => r.action === 'keep' && r.count === null
      && r.degrade === null && r.unmeasured === true && r.explain.lead === ''),
    `unmeasured rows keep with no count and no degrade (${key})`);
    ok(rows.filter((r) => r.tier === 4).every((r) => r.action === 'keep' && r.count === null
      && r.degrade === null && r.unmeasured === false && r.explain.lead === ''),
    `tier-4 rows keep with no count and no degrade (${key})`);
  }
  same(sortedIds(states.zero.filter((r) => r.unmeasured)), UNMEASURED_IDS,
    'unmeasured is true on exactly the four unmeasured rows (no sources given)');
  ok(states.zero.every((r) => r.tier !== 4
    || r.explain.detail === EXPANSION_CURSES.find((c) => c.id === r.id).removalRule),
  'a tier-4 row\'s detail is its removal rule');

  // The grocery and shop fallbacks: HEAD's wording, word for word. Pomologist's removal
  // rule at a32256f named grocery stores, so its fallback rows keep that rule.
  const FALLBACK = Object.freeze({ pomologist: 'grocery', bargain_hunter: 'shop' });
  const OWN = Object.freeze({ pomologist: 'fruit_source', bargain_hunter: 'retail_shop' });
  const HEAD_POMOLOGIST_RULE = 'The seekers have to find the same kind of fruit. Grocery '
    + 'stores are the signal, and nothing has to be bought.';
  const fbZero = audit(size, geoOf({ counts: zeros, sources: FALLBACK }), metrics);
  const pz = rowOf(fbZero, 'pomologist');
  ok(pz.action === 'warn' && pz.explain.lead === 'no grocery mapped here'
    && pz.explain.detail === `${HEAD_POMOLOGIST_RULE} No grocery is mapped inside the `
      + 'border, so fruit would have to come from somewhere this count does not see.'
    && pz.facts.some((f) => f.text === 'none mapped' && f.variant === 'warning'),
  'Pomologist on the grocery fallback: a zero keeps its old lead, rule and detail');
  const fbSome = rowOf(audit(size, geoOf({ counts: fives, sources: FALLBACK }), metrics),
    'pomologist');
  const fbNone = rowOf(audit(size, geoOf({ counts: {}, sources: FALLBACK }), metrics),
    'pomologist');
  ok(fbSome.action === 'keep' && fbSome.explain.detail === HEAD_POMOLOGIST_RULE
    && fbNone.action === 'keep' && fbNone.count === null && fbNone.degrade === 'osm_not_queried'
    && fbNone.explain.detail === `${HEAD_POMOLOGIST_RULE} ${NOT_AVAILABLE}`,
  'Pomologist on the grocery fallback: a count, or none, keeps a32256f\'s removal rule');
  const ownSome = rowOf(audit(size, geoOf({ counts: fives, sources: OWN }), metrics), 'pomologist');
  ok(ownSome.explain.detail === cat.pomologist.removalRule
    && !ownSome.why.includes('Grocery stores'),
  'Pomologist on its own layer prints the catalogue rule, which names no grocery stores');
  const bz = rowOf(fbZero, 'bargain_hunter');
  ok(bz.action === 'warn' && bz.explain.lead === 'no shops mapped here'
    && bz.explain.detail === `${cat.bargain_hunter.removalRule} No shop of any kind is mapped `
      + 'inside the border. It is still never auto-removed.'
    && bz.facts.some((f) => f.text === 'none mapped' && f.variant === 'warning'),
  'Bargain Hunter on the shop fallback: a zero keeps its old lead and detail');

  // Their own layers' zeros (no source known reads the same).
  for (const [label, sources] of [['their own layers', OWN], ['no source known', undefined]]) {
    const rows = audit(size, geoOf({ counts: zeros, sources }), metrics);
    const p = rowOf(rows, 'pomologist');
    const b = rowOf(rows, 'bargain_hunter');
    ok(p.action === 'warn' && p.explain.lead === 'no fruit seller mapped here'
      && /market/.test(p.why) && !/fruit tree/i.test(p.why),
    `Pomologist on ${label}: a zero says no fruit seller, markets included`);
    ok(b.action === 'warn' && b.explain.lead === 'no shop selling goods mapped here',
      `Bargain Hunter on ${label}: a zero says no shop selling goods`);
  }

  // A world without the Post Office or Archaeologist layer: not measured, never a degrade.
  const ABSENT = [
    ['post_office', 'These map files carry no post-office layer, so check your map app.',
      'Not measured: these map files have no post-office layer'],
    ['archaeologist', 'These map files carry no historic-structure layer, so judge your own area.',
      'Not measured: these map files have no historic-structure layer'],
  ];
  const absentRows = audit(size,
    geoOf({ counts: {}, sources: { post_office: null, archaeologist: null } }), metrics);
  for (const [id, sentence, predicate] of ABSENT) {
    const r = rowOf(absentRows, id);
    ok(r.action === 'keep' && r.count === null && r.degrade === null && r.unmeasured === true
      && r.explain.lead === '' && r.explain.detail === `${cat[id].removalRule} ${sentence}`
      && r.predicate === predicate,
    `${id} with its layer absent: keep, not measured, with the advice sentence`);
  }
  ok(rowOf(absentRows, 'post_office').facts.some((f) => f.text === 'costs money'),
    'Post Office with its layer absent still carries "costs money"');
  same(sortedIds(absentRows.filter((r) => r.unmeasured)),
    [...UNMEASURED_IDS, 'archaeologist', 'post_office'].sort(cmpStr),
    'with both layers absent, those two join the four unmeasured rows');

  // Sources the row cannot have are ignored.
  for (const [label, sources] of [['a null source', { pomologist: null }],
    ['a bogus shop source', { pomologist: 'shop' }]]) {
    const r = rowOf(audit(size, geoOf({ counts: zeros, sources }), metrics), 'pomologist');
    ok(r.explain.lead === 'no fruit seller mapped here' && r.unmeasured === false
      && r.predicate === rowOf(audit(size, geoOf({ sources: OWN }), metrics), 'pomologist').predicate,
    `Pomologist ignores ${label}`);
  }
  // With the map files unavailable no source is read: every count row is osm_unavailable.
  const deadRows = audit(size, geoOf({ available: false, counts: zeros,
    sources: { post_office: null, archaeologist: null, ...FALLBACK } }), metrics);
  ok(pick(deadRows, COUNT_IDS).every((r) => r.action === 'keep' && r.count === null
    && r.degrade === 'osm_unavailable' && r.unmeasured === false),
  'geo unavailable: sources are ignored and every count row is osm_unavailable');
  const ownWords = audit(size, geoOf({ sources: OWN }), metrics);
  ok(['pomologist', 'bargain_hunter'].every((id) => rowOf(deadRows, id).predicate
    === rowOf(ownWords, id).predicate),
  'geo unavailable: Pomologist and Bargain Hunter print their own layers\' words');

  if (head) {
    // The fallback rows are HEAD's rows, on every count state geo can be available in.
    const ids = ['bargain_hunter', 'pomologist'];
    const headRows = (counts, available = true) => pick(head.audit.auditExpansionCurses(size,
      geoOf({ available, counts }), {}, null, metrics), ids);
    for (const n of [0, 5]) {
      for (const m of [0, 5]) {
        const counts = { pomologist: n, bargain_hunter: m };
        same(pick(audit(size, geoOf({ counts, sources: FALLBACK }), metrics), ids),
          headRows(counts), `the fallback rows are HEAD's (pomologist ${n}, bargain_hunter ${m})`);
      }
    }
    same(pick(audit(size, geoOf({ counts: {}, sources: FALLBACK }), metrics), ids),
      headRows({}), 'the fallback rows are HEAD\'s with no count (osm_not_queried)');
    // Geo unavailable: no source is known, so the rows print their own layers' words:
    // the predicate, and Pomologist's removal rule (a32256f's named grocery stores).
    const was = headRows(zeros, false);
    const now = pick(audit(size, geoOf({ available: false, counts: zeros, sources: FALLBACK }),
      metrics), ids);
    const fields = (r) => JSON.stringify([r.action, r.count, r.degrade, r.explain.lead,
      r.facts]);
    ok(now.length === 2 && now.every((r, i) => fields(r) === fields(was[i])
      && r.degrade === 'osm_unavailable' && r.count === null),
    'geo unavailable: action, count, degrade, lead and facts are HEAD\'s');
    ok(rowOf(now, 'bargain_hunter').explain.detail === rowOf(was, 'bargain_hunter').explain.detail
      && rowOf(now, 'pomologist').explain.detail === rowOf(was, 'pomologist').explain.detail
        .replace(HEAD_POMOLOGIST_RULE, cat.pomologist.removalRule)
      && rowOf(was, 'pomologist').explain.detail.startsWith(HEAD_POMOLOGIST_RULE),
    'geo unavailable: the detail is HEAD\'s but for Pomologist\'s own-layer removal rule');
    ok(now.every((r) => r.predicate === rowOf(ownWords, r.id).predicate
      && r.predicate !== (was.find((w) => w.id === r.id) || {}).predicate),
    'geo unavailable: the predicate is the fruit-seller and retail words');
  } else {
    skip('the grocery and shop fallback rows against HEAD (pass --head <dir>)');
  }
}

// ── 3e · Hide-And-Seek-Ception ────────────────────────────────────────────────

function testClearanceAudit() {
  section('3e · auditExpansionCurses: Hide-And-Seek-Ception, measured from the feed');
  const size = sizeOf('medium');
  const metrics = { diameterM: 1e7 };
  const c = EXPANSION_CURSES.find((x) => x.id === 'hide_and_seek_ception');
  const M = VOL1_STATION_CLEARANCE_M;
  /** A StationClearance as worker.js hands it over, with one field overridden. `openSqM`
   *  (the exact test) is zero exactly when the share is, unless overridden. */
  const sc = (share, over = {}) => ({ stationClearance: {
    clearanceM: M, area: 'box', cellM: 20, rows: 100, cols: 100, cells: 10000, stops: 9,
    coverM: 284.8, clearShare: share, clearSqM: Number(share) * 4e6,
    openSqM: Number(share) === 0 ? 0 : Math.min(4e6, Number(share) * 4e6 + 2e5), areaSqM: 4e6,
    ...over,
  } });
  const row = (vol1, geo = geoOf()) => rowOf(audit(size, geo, metrics, vol1), c.id);
  const texts = (r) => r.facts.map((f) => f.text);
  const TWO = 'needs two or more seekers';

  for (const [label, vol1] of [['no vol1 argument', undefined],
    ['stationClearance null', { stationClearance: null }], ['a NaN share', sc(Number.NaN)],
    ['a negative share', sc(-0.1)], ['a share above 1', sc(1.2)], ['a string share', sc('0.3')],
    ['a measurement at 304.8 m', sc(0.3, { clearanceM: 304.8 })],
    ['no openSqM', sc(0.3, { openSqM: undefined })], ['a NaN openSqM', sc(0.3, { openSqM: NaN })],
    ['a negative openSqM', sc(0.3, { openSqM: -1 })]]) {
    const r = row(vol1);
    ok(r.action === 'keep' && r.degrade === 'not_evaluated' && r.count === null
      && r.explain.lead === ''
      && r.explain.detail === `${c.removalRule} Ground away from every stop was not measured `
        + 'on this run.'
      && JSON.stringify(texts(r)) === JSON.stringify([TWO]),
    `${label}: keep, not_evaluated, the "not measured" detail`);
  }

  const none = row(sc(0));
  ok(none.action === 'warn' && none.degrade === null && none.count === null
    && none.explain.lead === 'no ground far enough from every stop'
    && none.facts.some((f) => f.text === 'none inside the border' && f.variant === 'warning'
      && f.icon === 'circle-minus')
    && none.explain.detail.includes(`${num(M)} m`),
  'a share of 0 warns: no ground far enough from every stop');

  // "None" is the exact test alone: a zero estimate beside open ground is "almost none".
  const sliver = row(sc(0, { openSqM: 1e4 }));
  ok(sliver.action === 'warn' && sliver.explain.lead === 'little ground far enough from every stop'
    && texts(sliver).includes('almost none of the border clear of stops')
    && !texts(sliver).includes('none inside the border'),
  'a zero share beside open ground (openSqM > 0) warns "almost none", never "none"');
  const strayNone = row(sc(0.3, { openSqM: 0 }));
  ok(strayNone.action === 'warn' && strayNone.explain.lead === 'no ground far enough from every stop',
    'openSqM 0 decides "none" (the exact test), whatever the estimate');
  const tiny = row(sc(0.0004));
  ok(tiny.action === 'warn' && tiny.explain.lead === 'little ground far enough from every stop'
    && texts(tiny).includes('almost none of the border clear of stops')
    && tiny.why.includes('Almost none') && tiny.why.includes('300 m')
    && !/0\.0%|less than 0\.1%/i.test(tiny.why),
  'a share under 0.1% warns and prints "almost none", not a figure');
  for (const [share, text, action] of [[0.01, '1.0%', 'warn'], [0.049, '4.9%', 'warn'],
    [0.0499, '4.9%', 'warn'], [0.05, '5.0%', 'keep'], [0.4, '40.0%', 'keep']]) {
    const r = row(sc(share));
    const fact = r.facts.find((f) => f.text.endsWith(' of the border clear of stops'));
    ok(r.action === action && r.degrade === null && r.count === null
      && fact !== undefined && fact.text === `${text} of the border clear of stops`
      && fact.variant === (action === 'warn' ? 'warning' : 'neutral')
      && r.why.includes(text) && (action === 'keep') === (r.explain.lead === ''),
    `a share of ${share}: ${action}, "${text} of the border clear of stops"`);
  }
  for (const s of [0.0499, 0.0499999999999, 0.05 - Number.EPSILON]) {
    const edge = row(sc(s));
    ok(edge.action === 'warn' && !JSON.stringify([edge.why, edge.facts]).includes('5.0%')
      && texts(edge).includes('4.9% of the border clear of stops'),
    `a flagged ${s} prints 4.9%, never 5.0% (rounded down, capped under the threshold)`);
  }

  const sweep = [];
  for (let i = 0; i <= 100; i++) sweep.push(row(sc(i / 100)), row(sc(i / 10000)));
  ok(sweep.every((r) => r.action !== 'remove' && r.action !== 'player-choice'),
    'no share ever removes the curse');
  ok(sweep.every((r) => texts(r).includes(TWO)), 'every share keeps the two-seekers fact');
  ok(sweep.every((r) => explainHolds(r.explain.lead, r.facts, r.why)),
    'Explain rule: every number in the lead or a fact is in why');

  const dead = row(sc(0), geoOf({ available: false, counts: { hide_and_seek_ception: 3 } }));
  ok(dead.action === 'warn' && dead.degrade === null && dead.count === null,
    'with the map files unavailable it still decides from the feed, no degrade');
  const stray = row(sc(0.4), geoOf({ counts: { hide_and_seek_ception: 0 } }));
  ok(stray.action === 'keep' && stray.count === null,
    'a stray count keyed by the curse id is ignored');
  ok(rowOf(audit(size, geoOf(), metrics, sc(0.2)), c.id).interpId === 'vol1_station_clearance'
    && rowOf(audit(size, geoOf(), metrics, sc(0.2)), c.id).unmeasured === false,
  'it links the station-clearance reading (what flags it) and is not an unmeasured row');
}

// ── 3f · the station-clearance grid ───────────────────────────────────────────

/** A seeded uniform generator (mulberry32), so the big fixture is the same every run. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function testStationClearance() {
  section('3f · stationClearance (gtfs/network.js)');
  const M_PER_DEG = 6371008.8 * Math.PI / 180;
  const LAT = 43;
  const LON = -85.7;
  const COS = Math.cos(LAT * Math.PI / 180);
  /** A point `north` and `east` metres from (43 N, -85.7). */
  const at = (north, east) => ({ lat: LAT + north / M_PER_DEG, lon: LON + east / (M_PER_DEG * COS) });
  /** A square border box of half-side `half` metres around the same centre. */
  const boxOf = (half) => {
    const sw = at(-half, -half);
    const ne = at(half, half);
    return [sw.lat, sw.lon, ne.lat, ne.lon];
  };
  const feedOf = (points) => ({ stops: Object.fromEntries(points.map((p, i) => [
    `s${String(i).padStart(5, '0')}`, p])) });
  const idsOf = (feed) => Object.keys(feed.stops).sort(cmpStr);
  const run = (feed, border, m = VOL1_STATION_CLEARANCE_M, ids = idsOf(feed)) => stationClearance(
    feed, ids, border, m);
  const BOX = Object.freeze({ kind: 'bbox', bbox: boxOf(1000) });
  const one = feedOf([at(0, 0)]);
  const FIELDS = ['area', 'areaSqM', 'cellM', 'cells', 'clearShare', 'clearSqM', 'clearanceM',
    'cols', 'coverM', 'openSqM', 'rows', 'stops'];

  // Nothing to say.
  eq(run(feedOf([]), BOX), null, 'no stops');
  eq(run(one, null), null, 'a null border');
  eq(run(one, { kind: 'bbox', bbox: [Number.NaN, BOX.bbox[1], BOX.bbox[2], BOX.bbox[3]] }), null,
    'a NaN in the box');
  eq(run(one, { kind: 'bbox', bbox: [BOX.bbox[2], BOX.bbox[1], BOX.bbox[0], BOX.bbox[3]] }), null,
    'S >= N');
  eq(run(one, { kind: 'bbox', bbox: [BOX.bbox[0], BOX.bbox[3], BOX.bbox[2], BOX.bbox[1]] }), null,
    'W >= E (no antimeridian support)');
  eq(run(one, BOX, 0), null, 'a clearance of 0');
  eq(run(one, BOX, VOL1_STATION_CLEARANCE_M, []), null, 'an empty stop list (nothing to measure from)');
  eq(run(feedOf([{ lat: Number.NaN, lon: LON }]), BOX), null, 'no stop with finite coordinates');

  // Stops that are all too far from the box to reach it are a measurement: all of it is clear.
  const far = run(feedOf([at(5000, 0)]), BOX);
  ok(far !== null && far.stops === 0 && far.clearShare === 1 && far.clearSqM === far.areaSqM
    && far.openSqM === far.areaSqM && far.areaSqM > 0,
  `a lone stop 5 km away: every cell clear, share 1, no stop counted (${far
    && `${far.stops}, ${far.clearShare}`})`);

  // One stop in the middle of a 2 km square: the true clear share is 1 - pi 300^2 / 4e6.
  const mid = run(one, BOX);
  ok(mid !== null && JSON.stringify(Object.keys(mid).sort(cmpStr)) === JSON.stringify(FIELDS),
    'the result has exactly the StationClearance fields (no order-dependent counter)');
  const midTrue = 1 - Math.PI * 300 * 300 / 4e6;
  ok(mid !== null && mid.area === 'box' && mid.clearanceM === 300 && mid.stops === 1
    && mid.cellM >= CLEARANCE_MIN_CELL_M && Math.abs(mid.clearShare - midTrue) < 0.003,
  `one stop at the centre of a 2 km box: the estimate is within 0.003 of ${midTrue.toFixed(4)} `
    + `(${mid && mid.clearShare})`);
  ok(mid !== null && mid.openSqM / mid.areaSqM >= midTrue && mid.clearSqM <= mid.openSqM,
    'the open area is an upper bound for a box, and never under the estimate');
  ok(mid !== null && Math.abs(mid.clearSqM / mid.areaSqM - mid.clearShare) < 1e-12
    && mid.coverM > 0 && mid.coverM < 300 && mid.cells === mid.rows * mid.cols,
  'share = clear / area, the cover radius is under the clearance, every box cell is in play');

  // A square lattice whose gaps are small: the estimate follows the true share, where the
  // old upper bound (whole cells near a stop) read 6.17% here and kept the row.
  for (const [spacing, cap] of [[450, 0.02], [500, 0.06]]) {
    // Stops at every multiple of the spacing, out past the box plus 300 m.
    const pts = [];
    for (let i = -5; i <= 5; i++) {
      for (let j = -5; j <= 5; j++) pts.push(at(i * spacing, j * spacing));
    }
    // The true share over one lattice square, on a 1 m grid (the lattice tiles the box).
    let hit = 0;
    let all = 0;
    for (let y = 0.5; y < spacing; y += 1) {
      for (let x = 0.5; x < spacing; x += 1) {
        all++;
        const dx = Math.min(x, spacing - x);
        const dy = Math.min(y, spacing - y);
        if (dx * dx + dy * dy >= 300 * 300) hit++;
      }
    }
    const truth = hit / all;
    // Edges through lattice-square centres: two half squares and four whole ones a side,
    // each with the same share by symmetry.
    const g = run(feedOf(pts), { kind: 'bbox', bbox: boxOf(2.5 * spacing) });
    ok(g !== null && g.openSqM > 0 && Math.abs(g.clearShare - truth) < 0.01 && g.clearShare < cap,
      `a ${spacing} m lattice: the estimate is within 0.01 of the true ${(truth * 100).toFixed(2)}% `
        + `(${g && (g.clearShare * 100).toFixed(2)}%)`);
  }

  // A 150 m lattice over the box and 300 m beyond it: no ground is 300 m from a stop.
  const lattice = [];
  for (let n = -1300; n <= 1400; n += 150) {
    for (let e = -1300; e <= 1400; e += 150) lattice.push(at(n, e));
  }
  const full = run(feedOf(lattice), BOX);
  ok(full !== null && full.openSqM === 0 && full.clearShare === 0 && full.clearSqM === 0,
    `a 150 m lattice covering the box: none, exactly (${full && full.openSqM})`);

  // An inferred border pads the stops' box by one hiding-zone radius (402.336 m at Small and
  // Medium), more than 300 m: the strip along its edge is clear by construction, so even a
  // lattice that covers its own box leaves open ground and "none" is unreachable there.
  const inner = [];
  for (let n = -1500; n <= 1500; n += 150) {
    for (let e = -1500; e <= 1500; e += 150) inner.push(at(n, e));
  }
  const padM = S1_SIZE_PARAMS.medium.zoneRadiusM;
  const padded = run(feedOf(inner), { kind: 'bbox', bbox: boxOf(1500 + padM) });
  // Covered: the lattice's own square grown by 300 m, rounded corners included.
  const stripTrue = 1 - (3000 ** 2 + 4 * 3000 * 300 + Math.PI * 300 ** 2)
    / (2 * (1500 + padM)) ** 2;
  ok(padM > 300 && padded !== null && padded.openSqM > 0
    && padded.clearShare > stripTrue - 0.02 && padded.clearShare < stripTrue + 0.02,
  `a lattice padded by one Medium zone radius: open ground, about the edge strip's `
    + `${(stripTrue * 100).toFixed(1)}% (${padded && (padded.clearShare * 100).toFixed(1)}%)`);

  // The same lattice with a pocket: every stop within 320 m of the centre taken out and a
  // ring of 36 put back at exactly 320 m. The centre is 300 m+ from every stop, a pocket
  // far smaller than the box, and it must still be found.
  const ring = Array.from({ length: 36 }, (_, k) => {
    const t = (k * 10 * Math.PI) / 180;
    return at(320 * Math.cos(t), 320 * Math.sin(t));
  });
  const pocketFeed = feedOf([...lattice.filter((p) => haversineM(LAT, LON, p.lat, p.lon) > 320),
    ...ring]);
  const pocket = run(pocketFeed, BOX);
  ok(pocket !== null && pocket.openSqM > 0 && pocket.clearShare < 0.01,
    `a pocket 320 m from every stop is never read as none: open > 0, share < 0.01 (${pocket
      && `${pocket.openSqM}, ${pocket.clearShare}`})`);

  // A stop just outside the edge lowers the share; a far one is not counted.
  const edge = run(feedOf([at(0, 1100), at(5000, 5000)]), BOX);
  ok(edge !== null && edge.stops === 1 && edge.clearShare > 0 && edge.clearShare < 1,
    `a stop 100 m outside the edge lowers the share, the far one is ignored (${edge && edge.clearShare})`);

  // A circle border: the circle as drawn, its rim cells weighted whole.
  const R = 1000;
  const lift = Math.min(89, Math.abs(LAT) + R / M_PER_DEG) * Math.PI / 180;
  const circleBox = [LAT - R / M_PER_DEG, LON - R / (M_PER_DEG * Math.cos(lift)),
    LAT + R / M_PER_DEG, LON + R / (M_PER_DEG * Math.cos(lift))];
  const corner = feedOf([at(950, 950)]);   // inside the circle's box, 1,343 m from its centre
  const circle = run(corner, { kind: 'circle', circle: [LAT, LON, R], bbox: BOX.bbox });
  const square = run(corner, { kind: 'bbox', bbox: circleBox });
  ok(circle !== null && circle.area === 'circle'
    && Math.abs(circle.areaSqM / (Math.PI * R * R) - 1) < 0.02,
  `a circle border measures the circle by cell centres: area within 2% of pi r^2 (${circle
    && circle.areaSqM})`);
  ok(circle !== null && circle.clearSqM <= circle.openSqM,
    'a circle: the estimate never exceeds the open area of the cells that can meet it');

  // The circle is the ring the map draws (gtfs/infer.js s1CircleGeojson): a planar ellipse
  // in degrees, 111,132 m a degree of latitude and 111,320 m x cos(centre) of longitude,
  // which on a 100 km circle at 60 N strays a few hundred metres from a haversine circle.
  // Its area on the sphere, integrated in 200,000 latitude strips, is what the grid must
  // find; the haversine circle's is 5e-4 away, far outside the grid's own error.
  const ringArea = (lat0, r) => {
    const kLon = 111320 * Math.max(0.05, Math.cos(lat0 * Math.PI / 180));
    const half = r / 111132;
    const strips = 200000;
    const step = 2 * half / strips;
    let sum = 0;
    for (let i = 0; i < strips; i++) {
      const lat = lat0 - half + (i + 0.5) * step;
      const y = (lat - lat0) * 111132;
      sum += M_PER_DEG * M_PER_DEG * Math.cos(lat * Math.PI / 180)
        * (2 * Math.sqrt(Math.max(0, r * r - y * y)) / kLon) * step;
    }
    return sum;
  };
  // The ring's scale lives in two files; the drawing side must still use it.
  const inferSrc = readFileSync(new URL('../gtfs/infer.js', import.meta.url), 'utf8');
  const ringFn = inferSrc.slice(inferSrc.indexOf('function s1CircleGeojson('),
    inferSrc.indexOf('\n}\n', inferSrc.indexOf('function s1CircleGeojson(')));
  ok(ringFn.includes('/ 111132.0') && ringFn.includes('111320.0 * Math.max(0.05, Math.cos(lat'),
    'infer.js still draws the circle with the scale stationClearance measures it in');
  const BIG_R = 100000;
  const drawn = run(feedOf([{ lat: 60, lon: 10 }]), { kind: 'circle', circle: [60, 10, BIG_R],
    bbox: BOX.bbox });
  const ringSqM = ringArea(60, BIG_R);
  const capSqM = 2 * Math.PI * 6371008.8 ** 2 * (1 - Math.cos(BIG_R / 6371008.8));
  ok(drawn !== null && Math.abs(drawn.areaSqM / ringSqM - 1) < 1e-4
    && Math.abs(drawn.areaSqM / capSqM - 1) > 3e-4,
  `a 100 km circle at 60 N measures the drawn ring, not a haversine circle: area off the `
    + `ring's by ${drawn && (drawn.areaSqM / ringSqM - 1).toExponential(1)}, off the haversine `
    + `circle's by ${drawn && (drawn.areaSqM / capSqM - 1).toExponential(1)}`);
  ok(circle !== null && square !== null && circle.cells / square.cells >= 0.75
    && circle.cells / square.cells <= 0.85,
  `the circle keeps 0.75-0.85 of its box's cells (${circle && square
    && (circle.cells / square.cells).toFixed(4)})`);

  // Deterministic: a permuted stop list, and a second call, give the same object.
  const ids = idsOf(pocketFeed);
  const shuffled = ids.slice();
  const rand = seeded(7);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  same(run(pocketFeed, BOX, VOL1_STATION_CLEARANCE_M, shuffled), pocket,
    'a permuted stop list gives a deep-equal result');
  same(run(pocketFeed, BOX), pocket, 'two calls give deep-equal results');

  // Bounded cost: 20,000 stops in a 1-degree box stay under the cell cap.
  const r2 = seeded(42);
  const many = feedOf(Array.from({ length: 20000 }, () => ({
    lat: 42.5 + r2(), lon: -86.2 + r2() })));
  const big = run(many, { kind: 'bbox', bbox: [42.5, -86.2, 43.5, -85.2] });
  ok(big !== null && big.cellM >= CLEARANCE_MIN_CELL_M
    && big.rows * big.cols <= CLEARANCE_MAX_CELLS + big.rows + big.cols + 1,
  `20,000 stops in a 1-degree box: measured within the cell cap (${big
    && `${big.rows} x ${big.cols} at ${big.cellM} m`})`);
  // A box so large its cells are too coarse for any to lie wholly within 300 m of a stop
  // still gets the centre estimate; the exact test can then only say "some point may".
  const huge = run(feedOf([{ lat: 43, lon: -85.7 }]),
    { kind: 'bbox', bbox: [40.75, -88.7, 45.25, -82.7] });
  ok(huge !== null && huge.stops === 1 && huge.rows * huge.cols <= CLEARANCE_MAX_CELLS
    && huge.coverM < VOL1_STATION_CLEARANCE_M / 2 && huge.openSqM > 0
    && huge.clearShare > 0.999 && huge.clearShare < 1,
  `a 4.5 x 6 degree box with one stop: a coarse grid still measures the share (${huge
    && `${huge.rows} x ${huge.cols} at ${huge.cellM} m, share ${huge.clearShare}`})`);
  // Coarser still, cells wider than the distance allows to cover at all: coverM is 0, no
  // cell is covered, so the open area is the whole box and "none" cannot be read.
  const vast = run(feedOf([{ lat: 43, lon: -85.7 }]),
    { kind: 'bbox', bbox: [37, -94, 49, -77] });
  ok(vast !== null && vast.coverM === 0 && vast.openSqM === vast.areaSqM
    && vast.clearShare > 0.999 && vast.rows * vast.cols <= CLEARANCE_MAX_CELLS,
  `a 12 x 17 degree box: nothing covered, all of it open, the share still read (${vast
    && `${vast.cellM} m cells, cover ${vast.coverM}`})`);
}

function testFlags() {
  section('3d · auditExpansionCurses: spending, two-seeker and unsettled flags');
  const rows = audit(sizeOf('medium'), geoOf(), { diameterM: 1e7 });
  const has = (r, text) => r.facts.some((f) => f.text === text);

  same(sortedIds(rows.filter((r) => r.spending)), SPENDING_IDS,
    'spending is true on the two money curses');
  ok(rows.every((r) => has(r, 'costs money') === r.spending),
    'exactly they carry a "costs money" fact');
  ok(rows.filter((r) => r.spending)
    .every((r) => r.facts.find((f) => f.text === 'costs money')?.icon === 'coins'),
    'with the coins icon');
  same(sortedIds(rows.filter((r) => has(r, 'needs two or more seekers'))), TWO_SEEKER_IDS,
    'the four two-seeker curses carry a "needs two or more seekers" fact');
  ok(rows.filter((r) => TWO_SEEKER_IDS.includes(r.id)).every((r) => r.action === 'keep'),
    'player count never removes a curse');

  for (const name of SIZES) {
    const sized = audit(sizeOf(name), geoOf(), { diameterM: 1e7 });
    const want = name === 'small' ? ['five_minute_king', 'untethered_spirit']
      : ['express_route', 'five_minute_king', 'untethered_spirit'];
    same(sortedIds(sized.filter((r) => r.unsettled)), want,
      `unsettled rows in a ${capWord(name)} game`);
    ok(sized.every((r) => has(r, 'cost unsettled') === r.unsettled),
      `the "cost unsettled" fact follows the flag (${name})`);
    eq(rowOf(sized, 'express_route').interpId, 'vol1_unsettled_costs',
      `Express Route links vol1_unsettled_costs in a ${capWord(name)} game too`);
  }
}

// ── 4 · the house rules ───────────────────────────────────────────────────────

const HUB = Object.freeze({
  dominant: true, name: 'Central Station', routeShare: 0.75, alternatives: [],
});

/** reportParts as worker.js hands them over, with `expansionVol1` only when given. */
function parts(sizeName, curses, flag, extra = {}) {
  const p = {
    metrics: {
      bestDay: 'weekday', perDay: { weekday: { dayLabel: 'Weekday' } }, weekendRatio: 0.5,
      medianLastDepartureS: 82800, networkShape: 'radial', ...(extra.metrics || {}),
    },
    fitness: null,
    size: sizeOf(sizeName),
    hub: HUB,
    border: null,
    curses,
    questions: [],
    feed: null,
  };
  if (flag !== undefined) p.expansionVol1 = flag;
  return p;
}

const VOL1_RULES = Object.freeze({
  vol1_two_seekers: 47, vol1_deck_mix: 48, vol1_unsettled_cards: 49,
  vol1_percent_bonuses: 63, vol1_time_traps: 65,
});
const ON_VARIANTS = Object.freeze(['hand_limit', 'no_spending_toggle']);

/** The base audit on three geo states: map files unavailable, every count zero, plenty. */
function baseScenarios(size) {
  const zeros = Object.fromEntries(CURSES.map((c) => [c.id, 0]));
  const plenty = Object.fromEntries(CURSES.map((c) => [c.id, 9]));
  return {
    unavailable: auditCurses(size, emptyGeoData(DOT), {}, null, null),
    zero: auditCurses(size, { ...emptyGeoData(DOT), available: true, curseCounts: zeros },
      {}, 'us', null),
    plenty: auditCurses(size, {
      ...emptyGeoData(DOT), available: true, curseCounts: plenty, cuisines: { fr: 4, it: 5 },
    }, {}, 'us', null),
  };
}

function testRecommendations(head) {
  section('4 · deriveRecommendations, OFF and ON');
  const ids = (recs) => recs.map((r) => r.id);
  const byId = (recs, id) => recs.find((r) => r.id === id);
  const D = EXPANSION_DECK;
  const draw2 = D.powerups.find((p) => p.key === 'draw2_expand2') || {};
  /** The ON rules for `pack` rows with one row changed. */
  const onWith = (base, pack, id, change) => deriveRecommendations(parts('medium',
    base.concat(pack.map((r) => (r.id === id ? { ...r, ...change } : r))), true));

  for (const sizeName of SIZES) {
    const size = sizeOf(sizeName);
    for (const [geoName, base] of Object.entries(baseScenarios(size))) {
      const tag = `${sizeName}, ${geoName}`;
      const off = deriveRecommendations(parts(sizeName, base));
      same(deriveRecommendations(parts(sizeName, base, false)), off,
        `${tag}: the flag false is the flag absent`);
      ok(!ids(off).some((id) => id in VOL1_RULES)
        && !JSON.stringify(off).includes('Expansion Pack'), `${tag}: OFF names no Vol. 1 rule or text`);
      if (head) {
        same(off, head.score.deriveRecommendations(parts(sizeName, base)),
          `${tag}: OFF is HEAD's, text for text`);
      }

      // ON, with the expansion rows a medium-wide map gives (nothing gated out).
      const geo = geoOf({ available: geoName !== 'unavailable',
        counts: geoName === 'zero' ? Object.fromEntries(COUNT_IDS.map((id) => [id, 0])) : {} });
      const pack = audit(size, geo, { diameterM: 1e6 });
      const on = deriveRecommendations(parts(sizeName, base.concat(pack), true));
      ok(ids(off).every((id) => ids(on).includes(id)), `${tag}: every OFF rule still fires ON`);
      // The spending switch also fires ON when the OFF trigger does not (its base
      // curses removed) but a Vol. 1 money curse is still in the deck.
      const spendNew = ids(off).includes('no_spending_toggle') ? [] : ['no_spending_toggle'];
      same(ids(on).filter((id) => !ids(off).includes(id)).sort(cmpStr),
        Object.keys(VOL1_RULES).concat(spendNew).sort(cmpStr),
        `${tag}: ON adds the five Vol. 1 rules${spendNew.length ? ' and the spending switch' : ''}`);
      ok(on.every((r) => !(r.id in VOL1_RULES) || r.priority === VOL1_RULES[r.id]),
        `${tag}: the Vol. 1 rules sit at priorities 47, 48, 49, 63 and 65`);
      const prios = on.map((r) => r.priority);
      eq(new Set(prios).size, prios.length, `${tag}: ON priorities are unique`);
      ok(prios.every((p, i) => i === 0 || prios[i - 1] <= p),
        `${tag}: ON rules come in priority order`);
      ok(on.filter((r) => !(r.id in VOL1_RULES) && !ON_VARIANTS.includes(r.id))
        .every((r) => JSON.stringify(r) === JSON.stringify(byId(off, r.id))),
      `${tag}: every rule but the two ON variants is OFF's, byte for byte`);
      const onRules = on.filter((r) => r.id in VOL1_RULES || ON_VARIANTS.includes(r.id));
      for (const r of onRules) {
        ok(explainHolds(r.explain.lead, r.facts, `${r.text} ${r.evidence}`),
          `${tag}: Explain rule holds for ${r.id}`);
      }
      ok(onRules.filter((r) => r.id in VOL1_RULES).every((r) => r.required === false
        && r.itemsMore === Math.max(0, r.items.length - 5)),
      `${tag}: the Vol. 1 rules are advice, never required`);
      same(deriveRecommendations(parts(sizeName, base.concat(pack), true)), on,
        `${tag}: ON is deterministic`);

      // The ON variants.
      const hand = byId(on, 'hand_limit');
      ok(hand.basis === 'interp' && hand.text.includes('Draw 2, Expand 2')
        && hand.text.includes(`raises it by ${num(draw2.expandBy)}`)
        && hand.explain.lead === `Start the hand limit at ${num(D.baseHand.limit)} cards`
        && !hand.facts.some((f) => /up to/.test(f.text)) && !/7 or 8/.test(hand.text),
      `${tag}: ON hand_limit names Draw 2, Expand 2 and claims no maximum`);
      const spend = byId(on, 'no_spending_toggle');
      ok(spend && spend.basis === 'interp'
        && spend.text.includes('From Expansion Pack Vol. 1, Anonymous Benefactor and Post Office '
          + 'also cost money')
        && spend.explain.lead === 'Agree whether anyone spends money'
        && ids(spend.items).join() === 'egg_partner,impressionable_consumer,lemon_phylactery,'
          + 'anonymous_benefactor,post_office',
      `${tag}: ON no_spending_toggle lists the two Vol. 1 curses`);

      // The new rules.
      const two = byId(on, 'vol1_two_seekers');
      ok(two && ids(two.items).join() === TWO_SEEKER_IDS.join()
        && two.text.includes('Hide-And-Seek-Ception, Mind Meld, Passenger Princess and Zipped Lip')
        && two.facts.length === 1 && two.facts[0].text === `${num(4)} need ${num(2)}+ seekers`,
      `${tag}: vol1_two_seekers sets the four aside`);
      const mix = byId(on, 'vol1_deck_mix');
      ok(mix && [num(D.added.total), num(D.base.total), num(D.pool.total), num(D.pool.curse),
        pct(D.poolCurseShare, 0), pct(D.rulebookShare.curse, 0), num(D.twinCurseIds.length)]
        .every((s) => mix.text.includes(s)), `${tag}: vol1_deck_mix quotes EXPANSION_DECK's numbers`);
      const unsettled = byId(on, 'vol1_unsettled_cards');
      const wantUnsettled = sizeName === 'small' ? ['five_minute_king', 'untethered_spirit']
        : ['express_route', 'five_minute_king', 'untethered_spirit'];
      ok(unsettled && ids(unsettled.items).join() === wantUnsettled.join()
        && unsettled.facts[0].text === `${num(wantUnsettled.length)} cards to agree`
        && unsettled.text.includes('Express Route') === (sizeName !== 'small'),
      `${tag}: vol1_unsettled_cards lists ${wantUnsettled.length} cards`);
      const percent = byId(on, 'vol1_percent_bonuses');
      ok(percent && percent.basis === 'rulebook' && D.percentBonuses.every((p) => percent.text
        .includes(`${num(p.count)} at ${pct(p.share, 0)}`))
        && percent.facts.every((f) => !/\d/.test(f.text)),
      `${tag}: vol1_percent_bonuses keeps the community counts out of its facts`);
      const traps = byId(on, 'vol1_time_traps');
      ok(traps && traps.basis === 'rulebook' && traps.text.includes(`has ${num(D.timeTrap.count)}`)
        && traps.facts.every((f) => !/\d/.test(f.text)),
      `${tag}: vol1_time_traps prints no trap numbers in facts`);
    }
  }

  // Data-driven, not an id list: the switch follows `spending` and skips removed rows.
  const size = sizeOf('medium');
  const base = baseScenarios(size).unavailable;
  const pack = audit(size, geoOf(), { diameterM: 1e6 });
  const flipped = pack.map((r) => (r.id === 'queue' ? { ...r, spending: true }
    : r.id === 'post_office' ? { ...r, action: 'remove' } : r));
  const spend = deriveRecommendations(parts('medium', base.concat(flipped), true))
    .find((r) => r.id === 'no_spending_toggle');
  ok(spend && ids(spend.items).slice(3).join() === 'anonymous_benefactor,queue'
    && spend.text.includes('Anonymous Benefactor and Queue also cost money'),
  'the spending switch reads the rows\' spending flag and skips removed rows');
  const lone = byId(onWith(base, pack, 'post_office', { action: 'remove' }), 'no_spending_toggle');
  ok(lone && lone.text.includes('Anonymous Benefactor also costs money'),
    'one row reads "also costs money"');
  const twoGone = byId(onWith(base, pack, 'mind_meld', { action: 'remove' }), 'vol1_two_seekers');
  ok(twoGone
    && ids(twoGone.items).join() === 'hide_and_seek_ception,passenger_princess,zipped_lip',
    'vol1_two_seekers skips a removed row');

  // The expansion audit failed: ON with base rows only.
  const off = deriveRecommendations(parts('medium', base));
  const failedAudit = deriveRecommendations(parts('medium', base, true));
  ok(!ids(failedAudit).includes('vol1_two_seekers')
    && !ids(failedAudit).includes('vol1_unsettled_cards'),
    'no Vol. 1 rows: no two-seeker or unsettled rule');
  same(byId(failedAudit, 'no_spending_toggle'), byId(off, 'no_spending_toggle'),
    'no Vol. 1 rows: the spending switch is the OFF rule');
  ok(['vol1_deck_mix', 'vol1_percent_bonuses', 'vol1_time_traps']
    .every((id) => ids(failedAudit).includes(id))
    && byId(failedAudit, 'hand_limit')?.basis === 'interp',
  'no Vol. 1 rows: the rules that read only EXPANSION_DECK still fire');

  // A gate removal joins remove_curses, ON only.
  const large = sizeOf('large');
  const tiny = audit(large, geoOf(), { diameterM: 1000 });
  const removed = deriveRecommendations(
    parts('large', baseScenarios(large).unavailable.concat(tiny), true))
    .find((r) => r.id === 'remove_curses');
  ok(removed && ids(removed.items).join() === GATE_IDS.slice().sort(cmpStr).join()
    && removed.text.includes('Take 4 curses out of the deck'),
  'a tiny Large map: remove_curses lists the four gated curses');
}

// ── 5 · the base audit against HEAD ───────────────────────────────────────────

function testBaseAudit(head) {
  section('5 · auditCurses is untouched');
  if (!head) {
    skip('base auditCurses against HEAD (pass --head <dir>)');
    return;
  }
  for (const name of SIZES) {
    const size = sizeOf(name);
    const zeros = Object.fromEntries(CURSES.map((c) => [c.id, 0]));
    for (const [label, geo, cc] of [
      ['unavailable', emptyGeoData(DOT), null],
      ['all zero', { ...emptyGeoData(DOT), available: true, curseCounts: zeros }, 'de'],
      ['with Vol. 1 keys present', { ...emptyGeoData(DOT), available: true,
        curseCounts: { ...zeros, bargain_hunter: 0, seabird: 0 } }, 'us'],
    ]) {
      same(auditCurses(size, geo, {}, cc, { diameterM: 1000 }),
        head.audit.auditCurses(size, geo, {}, cc, { diameterM: 1000 }),
        `${name}, ${label}: base auditCurses is HEAD's`);
    }
  }
  same([CURSES, INTERPRETATIONS, QUESTIONS],
    [head.catalogue.CURSES, head.catalogue.INTERPRETATIONS, head.catalogue.QUESTIONS],
    'CURSES, INTERPRETATIONS and QUESTIONS are HEAD\'s');
}

// ── main ──────────────────────────────────────────────────────────────────────

async function loadHead() {
  if (!HEAD_DIR) return null;
  const at = (rel) => import(pathToFileURL(path.join(HEAD_DIR, rel)).href);
  try {
    return {
      score: await at('rules/score.js'),
      audit: await at('rules/audit.js'),
      catalogue: await at('rules/catalogue.js'),
      geodata: await at('osm/geodata.js'),
    };
  } catch (err) {
    failed++;
    console.error(`  FAIL --head ${HEAD_DIR} does not load: ${err && err.message ? err.message : err}`);
    return null;
  }
}

/** Run one section; a throw (in the code under test or here) is one FAIL, and the rest run. */
async function guard(title, fn) {
  try {
    await fn();
  } catch (err) {
    failed++;
    const where = err && err.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : String(err);
    console.error(`  FAIL ${title} threw: ${where}`);
  }
}

async function main() {
  const head = await loadHead();
  await guard('1 · the catalogue', () => testCatalogue());
  await guard('2 · the geodata gate', () => testGeodata(head));
  await guard('3a · audit shape', () => testAuditShape());
  await guard('3b · distance gates', () => testGates());
  await guard('3c · counts and unmeasured rows', () => testSignals(head));
  await guard('3d · flags', () => testFlags());
  await guard('3e · Hide-And-Seek-Ception', () => testClearanceAudit());
  await guard('3f · station clearance', () => testStationClearance());
  await guard('4 · house rules', () => testRecommendations(head));
  await guard('5 · base audit', () => testBaseAudit(head));

  section('6 · normaliseRerunOptions');
  skip('normaliseRerunOptions: app.js touches document at import, so it cannot load in Node');

  const tail = skipped ? `, ${skipped} skipped` : '';
  console.log(`${failed ? 'FAIL' : 'PASS'}: ${passed} passed, ${failed} failed${tail}`);
  return failed ? 1 : 0;
}

process.exitCode = await main();
