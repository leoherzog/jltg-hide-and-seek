#!/usr/bin/env node
// tools/test-expansion.mjs — Expansion Pack Vol. 1, checked without a network
//
// The pack is catalogue data plus three pure functions: `auditExpansionCurses`
// (rules/audit.js), the gated half of `curseCounts` (osm/geodata.js) and the ON rules
// of `deriveRecommendations` (rules/score.js). Each is proven here from inline
// fixtures: no feed, no world files, no HTTP. `tools/smoke.mjs` runs the same toggle
// end to end on the reference feed.
//
// Asserted, in order:
//   1  the catalogue: EXPANSION_CURSES, EXPANSION_DECK, EXPANSION_DISTANCE_GATES and
//      EXPANSION_INTERPRETATIONS, with the settled name and wording fixes;
//   2  the geodata gate, on a stub world: OFF answers exactly the base keys, ON adds the
//      six count rows from data already in hand (no extra range request), and a missing
//      source stays absent, never zero;
//   3  the audit: every distance gate's remove / warn / keep boundaries at every size,
//      the shorter twin, the strict comparison, the larger reach, the missing-box path;
//      a zero count warns and never removes, null keeps with a degrade, the unmeasured
//      rows always keep; the spending, two-seeker and size-dependent unsettled flags;
//   4  the house rules: OFF unchanged by the flag, the ON variants and the five new
//      rules, the Explain rule on every ON rule, unique priorities.
//
// `--head <dir>` also compares every OFF output with the code at HEAD. <dir> holds a
// HEAD copy of the worker modules, made with
//   mkdir -p <dir> && git archive HEAD rules lib gtfs osm | tar -x -C <dir>
// Without it those checks print SKIP and do not fail.
//
// `normaliseRerunOptions` lives in app.js, which touches `document` at import and so
// cannot load in Node: it is not covered here and prints SKIP.
//
// Shape and relation assertions on fixtures this file owns, never golden numbers.
//
//   node tools/test-expansion.mjs [--quiet] [--head <dir>]

import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import {
  CURSES, QUESTIONS, INTERPRETATIONS, EXPANSION_CURSES, EXPANSION_INTERPRETATIONS,
  EXPANSION_DECK, EXPANSION_DISTANCE_GATES, VOL1_GATE_RARE_SHARE,
} from '../rules/catalogue.js';
import { auditCurses, auditExpansionCurses } from '../rules/audit.js';
import { deriveRecommendations } from '../rules/score.js';
import {
  GEO_CATEGORIES, CURSE_PREDICATE_MAP, CURSE_PREDICATE_SELECTORS, CURSE_WORLD_LAYERS,
  CURSE_FROM_CATEGORY, CURSE_FROM_DENSITY, CURSE_CATEGORY_ALIASES,
  EXPANSION_CURSE_FROM_CATEGORY, EXPANSION_CURSE_SUMS, EXPANSION_CURSE_PREDICATE_MAP,
  EXPANSION_CURSE_PREDICATE_SELECTORS, curseCounts, emptyGeoData,
} from '../osm/geodata.js';
import { S1_SIZE_PARAMS } from '../gtfs/network.js';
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

const geoOf = ({ available = true, counts = {}, bbox = DOT } = {}) => ({
  available, curseCounts: counts, bbox: bbox === null ? undefined : Array.from(bbox),
});
const audit = (size, geo, metrics) => auditExpansionCurses(size, geo, {}, null, metrics);
const rowOf = (rows, id) => rows.find((r) => r.id === id);

const GATE_IDS = Object.freeze(EXPANSION_CURSES
  .filter((c) => c.predicateKey === 'distance_gate').map((c) => c.id));
const COUNT_IDS = Object.freeze(EXPANSION_CURSES
  .filter((c) => c.predicateKey !== null && c.predicateKey !== 'distance_gate').map((c) => c.id));
const UNMEASURED_IDS = Object.freeze(['anonymous_benefactor', 'archaeologist',
  'hide_and_seek_ception', 'post_office', 'queue', 'quill', 'shrewd_critic']);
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

  const KEYS = ['animal_habitat', 'commercial_airport', 'distance_gate', 'grocery', 'museum',
    'shop', 'water_or_coast'];
  ok(EXPANSION_CURSES.every((c) => c.predicateKey === null || KEYS.includes(c.predicateKey)),
    'every predicateKey is null or one of the seven known keys');
  same([...new Set(EXPANSION_CURSES.map((c) => c.predicateKey).filter(Boolean))].sort(cmpStr),
    KEYS, 'all seven keys are used');
  ok(EXPANSION_CURSES.every((c) => c.pack === 'vol1' && typeof c.spending === 'boolean'
    && (c.minSeekers === 1 || c.minSeekers === 2)), 'pack, spending and minSeekers are well typed');
  same(sortedIds(EXPANSION_CURSES.filter((c) => c.spending)), SPENDING_IDS,
    'exactly two curses cost money');
  same(sortedIds(EXPANSION_CURSES.filter((c) => c.minSeekers === 2)), TWO_SEEKER_IDS,
    'exactly four curses need two seekers');
  same(sortedIds(EXPANSION_CURSES.filter((c) => c.tier === 3 && c.predicateKey === null)),
    UNMEASURED_IDS, 'the seven tier-3 rows with no predicate are the unmeasured ones');
  eq(COUNT_IDS.length, 6, 'six rows read an OpenStreetMap count');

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
  eq(byId.pomologist.removalRule, 'The seekers have to find the same kind of fruit. Grocery '
    + 'stores are the signal, and nothing has to be bought.', 'Pomologist\'s removal rule');
  ok(!/market|fruit tree/i.test(byId.pomologist.removalRule),
    'Pomologist mentions neither markets nor fruit trees');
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
    'vol1_sources', 'vol1_spending_curses', 'vol1_tiers_are_our_call', 'vol1_trap_details',
    'vol1_two_seekers_reading', 'vol1_unsettled_costs'], 'the nine Vol. 1 interpretations');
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
}

// ── 2 · the geodata gate ──────────────────────────────────────────────────────

/**
 * A world that answers from memory. `layers` maps a world-file key to a count: 0 is a
 * manifest entry with no file (a genuine zero), n > 0 a memoised reader whose search
 * returns n hits. Every search is tallied, so a run that reads more is caught.
 */
function stubWorld(layers) {
  const manifest = { layers: {} };
  const readers = new Map();
  const calls = { search: 0 };
  for (const [key, n] of Object.entries(layers)) {
    if (n === 0) {
      manifest.layers[key] = { features: 0 };
    } else {
      manifest.layers[key] = { path: `${key}.fgb`, features: n };
      readers.set(key, {
        search: async () => { calls.search++; return Array.from({ length: n }, (_, i) => i); },
      });
    }
  }
  return { world: { manifest, readers, baseUrl: 'stub://world' }, calls };
}

const stubGeo = (counts) => ({ counts: { ...counts }, pois: {}, admin: { countryCode: null } });
const GEO_COUNTS = Object.freeze({
  shop: 4, grocery: 0, newsagent: 3, museum: 2, commercial_airport: 0, coastline: 1,
});
const LAYERS = Object.freeze({ curse_water: 2, curse_animal_habitat: 0 });

async function testGeodata(head) {
  section('2 · the geodata gate (a stub world, no requests)');
  const countIds = COUNT_IDS.slice().sort(cmpStr);

  // The tables.
  same(EXPANSION_CURSE_PREDICATE_MAP.map(([id]) => id), countIds,
    'EXPANSION_CURSE_PREDICATE_MAP covers exactly the six count rows, sorted by id');
  ok(EXPANSION_CURSE_PREDICATE_MAP.every(([id, p]) => (EXPANSION_CURSES.find((c) => c.id === id) || {})
    .predicateKey === p), 'each map row names its catalogue row\'s predicateKey');
  const catKeys = new Set(GEO_CATEGORIES.map((c) => c.key));
  ok(EXPANSION_CURSE_FROM_CATEGORY.every((k) => catKeys.has(k)),
    'every category-backed Vol. 1 predicate is an existing GEO_CATEGORIES key');
  const worldPreds = CURSE_WORLD_LAYERS.map(([p]) => p);
  ok(EXPANSION_CURSE_SUMS.every(([, rawKey, countsKey]) => worldPreds.includes(rawKey)
    && catKeys.has(countsKey)), 'each sum reads a base curse layer and an existing category');
  const basePreds = new Set(CURSE_PREDICATE_MAP.map(([, p]) => p));
  const vol1Preds = new Set([...EXPANSION_CURSE_FROM_CATEGORY,
    ...EXPANSION_CURSE_SUMS.map(([p]) => p)]);
  ok(EXPANSION_CURSE_PREDICATE_MAP.every(([, p]) => basePreds.has(p) || vol1Preds.has(p)),
    'every Vol. 1 predicate is a base predicate or built from data already in hand');
  same(EXPANSION_CURSE_PREDICATE_SELECTORS.map(([k]) => k), [...vol1Preds].sort(cmpStr),
    'selectors exist for the new predicate keys only');
  ok(EXPANSION_CURSE_PREDICATE_SELECTORS.every(([, s]) => typeof s === 'string'
    && s.includes('{{bbox}}')), 'each selector is Overpass QL over {{bbox}}');
  ok(!CURSE_PREDICATE_MAP.some(([id]) => EXPANSION_CURSES.some((c) => c.id === id))
    && !CURSE_PREDICATE_SELECTORS.some(([k]) => vol1Preds.has(k)),
  'no base curse table gained a Vol. 1 row');

  // curseCounts, OFF.
  const offStub = stubWorld(LAYERS);
  const off = await curseCounts(offStub.world, DOT, stubGeo(GEO_COUNTS), {});
  same(Object.keys(off).sort(cmpStr), ['bird_guide', 'egg_partner', 'impressionable_consumer',
    'lemon_phylactery', 'ransom_note', 'water_weight', 'zoologist'], 'OFF answers the base keys only');
  ok(!Object.keys(off).some((id) => EXPANSION_CURSES.some((c) => c.id === id)),
    'OFF answers no Vol. 1 curse');
  for (const loose of [1, 'true', 'yes']) {
    const s = stubWorld(LAYERS);
    same(await curseCounts(s.world, DOT, stubGeo(GEO_COUNTS), { expansionVol1: loose }), off,
      `hooks.expansionVol1 = ${JSON.stringify(loose)} is OFF (only true opens the gate)`);
  }

  // curseCounts, ON.
  const onStub = stubWorld(LAYERS);
  const on = await curseCounts(onStub.world, DOT, stubGeo(GEO_COUNTS), { expansionVol1: true });
  ok(Object.keys(off).every((k) => on[k] === off[k]), 'ON leaves every base key as OFF had it');
  same(Object.fromEntries(countIds.map((id) => [id, on[id]])), {
    bargain_hunter: 4, curious_explorer: 2, grass_toucher: 0, planespotter: 0, pomologist: 0,
    seabird: 3,
  }, 'ON answers the six count rows: shops, museums, green cover, airports, groceries, water + coast');
  eq(Object.keys(on).length, Object.keys(off).length + 6, 'ON adds exactly six keys');
  eq(onStub.calls.search, offStub.calls.search, 'ON makes no range request OFF does not');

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
    same(GEO_CATEGORIES, head.geodata.GEO_CATEGORIES, 'GEO_CATEGORIES is HEAD\'s (no new category)');
    same([CURSE_PREDICATE_MAP, CURSE_PREDICATE_SELECTORS, CURSE_WORLD_LAYERS, CURSE_FROM_CATEGORY,
      CURSE_FROM_DENSITY, CURSE_CATEGORY_ALIASES],
    [head.geodata.CURSE_PREDICATE_MAP, head.geodata.CURSE_PREDICATE_SELECTORS,
      head.geodata.CURSE_WORLD_LAYERS, head.geodata.CURSE_FROM_CATEGORY,
      head.geodata.CURSE_FROM_DENSITY, head.geodata.CURSE_CATEGORY_ALIASES],
    'the base curse tables are HEAD\'s');
  } else {
    skip('OFF curseCounts and the base tables against HEAD (pass --head <dir>)');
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
    && (r.interpId === 'vol1_counts_warn_only') === COUNT_IDS.includes(r.id)
    && (r.interpId === 'vol1_two_seekers_reading') === (cat[r.id].minSeekers === 2)
    && (r.interpId === 'vol1_spending_curses') === cat[r.id].spending
    && (r.interpId === 'vol1_unsettled_costs') === EXPANSION_DECK.unsettledCurseIds.includes(r.id)),
  'interpIds follow the gate, count, two-seeker, spending and unsettled flags');
  ok(rows.filter((r) => r.interpId === 'vol1_tiers_are_our_call').map((r) => r.id).join()
    === UNMEASURED_IDS
      .filter((id) => !SPENDING_IDS.includes(id) && !TWO_SEEKER_IDS.includes(id)).join(),
  'the other unmeasured rows link vol1_tiers_are_our_call');

  // Predicate strings: a base key reuses the base row's words unchanged.
  const basePred = Object.fromEntries(CURSES.map((c, i) => [c.predicateKey, base[i].predicate]));
  ok(rows.filter((r) => ['shop', 'grocery', 'animal_habitat'].includes(cat[r.id].predicateKey))
    .every((r) => r.predicate === basePred[cat[r.id].predicateKey]),
  'shop, grocery and green-cover rows print the base predicate words');
  ok(rows.filter((r) => ['museum', 'commercial_airport', 'water_or_coast']
    .includes(cat[r.id].predicateKey))
    .every((r) => r.predicate.startsWith('OSM: ')), 'the new OSM keys print OSM words');
  ok(rows.filter((r) => GATE_IDS.includes(r.id)).every((r) => r.predicate.startsWith('Geometry: ')),
    'gate rows print Geometry words');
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

function testSignals() {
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

  for (const id of COUNT_IDS) {
    const c = EXPANSION_CURSES.find((x) => x.id === id);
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
        && n.explain.detail === `${c.removalRule} The count was not available on this run.`,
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
  ok(!/market|fruit tree/i.test(rowOf(states.zero, 'pomologist').why),
    'Pomologist\'s zero note mentions neither markets nor fruit trees');

  for (const [key, rows] of Object.entries(states)) {
    ok(pick(rows, UNMEASURED_IDS).every((r) => r.action === 'keep' && r.count === null
      && r.degrade === null && r.unmeasured === true && r.explain.lead === ''),
    `unmeasured rows keep with no count and no degrade (${key})`);
    ok(rows.filter((r) => r.tier === 4).every((r) => r.action === 'keep' && r.count === null
      && r.degrade === null && r.unmeasured === false && r.explain.lead === ''),
    `tier-4 rows keep with no count and no degrade (${key})`);
  }
  same(sortedIds(states.zero.filter((r) => r.unmeasured)), UNMEASURED_IDS,
    'unmeasured is true on exactly the seven unmeasured rows');
  ok(states.zero.every((r) => r.tier !== 4
    || r.explain.detail === EXPANSION_CURSES.find((c) => c.id === r.id).removalRule),
  'a tier-4 row\'s detail is its removal rule');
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
  await guard('3c · counts and unmeasured rows', () => testSignals());
  await guard('3d · flags', () => testFlags());
  await guard('4 · house rules', () => testRecommendations(head));
  await guard('5 · base audit', () => testBaseAudit(head));

  section('6 · normaliseRerunOptions');
  skip('normaliseRerunOptions: app.js touches document at import, so it cannot load in Node');

  const tail = skipped ? `, ${skipped} skipped` : '';
  console.log(`${failed ? 'FAIL' : 'PASS'}: ${passed} passed, ${failed} failed${tail}`);
  return failed ? 1 : 0;
}

process.exitCode = await main();
