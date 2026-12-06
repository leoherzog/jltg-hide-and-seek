// ═══════════════════════════════════════════════════════════════════════════════
// S3 · QUESTION AND CURSE AUDIT
// ═══════════════════════════════════════════════════════════════════════════════
//
// Three things live here:
//
//   1. THE VERDICTS. Every question gets one of `functional`, `weak`, `degenerate`
//      (exactly one instance, so the answer never varies), `dead` (none) or
//      `unknown` (not evaluated, never a zero). `unaskable` is in the vocabulary
//      but no map earns it. A dead question still pays the hider a card, so it is
//      reported rather than dropped.
//
//   2. INFORMATION RESISTANCE. `answerSignature` computes what every zone would
//      answer; `survivalFractions` computes how many other zones answer the same.
//
//   3. THE CURSE DECK. Which of the 24 curses this map can support.
//
// Worker-side: no DOM, no wall clock, no entropy. Maps and Sets are iterated only
// after their keys have been sorted.

import {
  M_PER_MILE, M_PER_KM, QUARTER_MILE_M, SEEKER_SAMPLE_CAP, SURV_FULL_UNIVERSE_MAX,
  cmpStr, rhu, num, pct, mins, miles, milesRange, km, quantile, fillPct, explainText, capWord,
} from '../lib/core.js';
import { Projection, bboxContains, bboxExpand, haversineM } from '../lib/geo.js';
import { GEO_CATEGORIES, LOW_STREETVIEW_COUNTRIES } from '../osm/geodata.js';
import {
  QUESTIONS, CURSES, THERMO_DEGENERATE_SHARE, catalogueFor,
  EXPANSION_CURSES, EXPANSION_DECK, EXPANSION_DISTANCE_GATES, VOL1_GATE_RARE_SHARE,
  VOL1_STATION_CLEARANCE_M, VOL1_CLEAR_GROUND_RARE_SHARE,
} from './catalogue.js';

const RAD = Math.PI / 180.0;

// ── subject resolution: what data answers each question ───────────────────────
//
// Questions whose subject is not a GEO_CATEGORIES key (`geodataRef`): GTFS, an
// admin ladder, a boundary line, or a datum this pipeline does not carry.

const S3_SPECIAL_SUBJECT = Object.freeze({
  'matching.transit_line': Object.freeze(['gtfs_transit_line', null]),
  'matching.station_name_length': Object.freeze(['gtfs_name_length', null]),
  'matching.street_or_path': Object.freeze(['street', null]),
  'matching.landmass': Object.freeze(['landmass', null]),
  'matching.admin_1': Object.freeze(['admin', 1]),
  'matching.admin_2': Object.freeze(['admin', 2]),
  'matching.admin_3': Object.freeze(['admin', 3]),
  'matching.admin_4': Object.freeze(['admin', 4]),
  'measuring.international_border': Object.freeze(['border_line', 0]),
  'measuring.admin_1_border': Object.freeze(['border_line', 1]),
  'measuring.admin_2_border': Object.freeze(['border_line', 2]),
  'measuring.sea_level': Object.freeze(['dem', null]),
  'tentacle.metro_line': Object.freeze(['gtfs_metro_line', null]),
});

/**
 * Photo questions treated as answerable from anywhere. The last two are a
 * judgement call disclosed in catalogue.js's `photo_always_answerable` row;
 * keep the two lists in step.
 */
const S3_ALWAYS_PHOTOS = Object.freeze([
  'photo.you',
  'photo.the_sky',
  'photo.tallest_structure_in_your_current_sightline',
  'photo.widest_street',
  'photo.trace_nearest_street_path',
  'photo.half_mile_of_streets_traced',
]);

/** Photo questions answered by a per-zone icon count: id → [category, minimum]. */
const S3_PHOTO_COUNT = Object.freeze({
  'photo.any_building_visible_from_transit_station': Object.freeze(['building', 1]),
  'photo.tallest_building_visible_from_transit_station': Object.freeze(['building', 1]),
  'photo.2_buildings': Object.freeze(['building', 2]),
  'photo.5_buildings': Object.freeze(['building', 5]),
  'photo.restaurant_interior': Object.freeze(['restaurant', 1]),
  'photo.grocery_store_aisle': Object.freeze(['grocery', 1]),
  'photo.place_of_worship': Object.freeze(['place_of_worship', 1]),
});

/** Photo questions answered by a polygon intersecting the zone circle. */
const S3_PHOTO_POLYGON = Object.freeze({
  'photo.park': 'park',
  'photo.biggest_body_of_water': 'water',
});

const S3_ORDINAL_WORD = Object.freeze({
  0: 'international', 1: '1st', 2: '2nd', 3: '3rd', 4: '4th',
});

/** Eight fixed bearings, as unit vectors, for the thermometer decision boundary. */
const S3_BEARINGS = Object.freeze([0, 45, 90, 135, 180, 225, 270, 315].map(
  (b) => Object.freeze([Math.cos((90.0 - b) * RAD), Math.sin((90.0 - b) * RAD)]),
));

// Module-level memos, keyed on the zone universe (fixed for a run), so the audit
// and the pipeline never compute the same signature twice.
/** @type {Map<string, *>} */
const S3_MEMO = new Map();

/** A stable identity for the zone universe. One run has exactly one. */
function universeKey(zones) {
  if (!zones.length) return 'empty';
  return `${zones.length}\u0000${zones[0].zoneId}\u0000${zones[zones.length - 1].zoneId}`;
}

/**
 * Recover the run's projection from a zone's (lat, lon) and (x, y); `Projection`
 * is an exactly invertible affine map. `auditQuestions` is not handed one.
 */
function projFromZones(zones) {
  if (!zones.length) return new Projection(0.0, 0.0);
  const z = zones[0];
  const lat0 = z.lat - z.y / 111132.0;
  const mLon = 111320.0 * Math.cos(lat0 * RAD);
  const lon0 = z.lon - (mLon ? z.x / mLon : 0.0);
  return new Projection(lat0, lon0);
}

/**
 * The seeker index sample `S`, identical to the worker's: every zone at or below
 * `SURV_FULL_UNIVERSE_MAX`, else a strided sample capped at `SEEKER_SAMPLE_CAP`.
 * An off-by-one in the stride changes published numbers.
 * @param {Array<Object>} zones
 * @returns {number[]}
 */
export function seekerSample(zones) {
  const n = zones.length;
  const out = [];
  if (n <= SURV_FULL_UNIVERSE_MAX) {
    for (let i = 0; i < n; i++) out.push(i);
    return out;
  }
  const stride = Math.ceil(n / SEEKER_SAMPLE_CAP);
  for (let i = 0; i < n && out.length < SEEKER_SAMPLE_CAP; i += stride) out.push(i);
  return out;
}

/**
 * `d[zoneIndex * m + seekerPosition]` in metres, computed once per run. A flat
 * `Float64Array`: every radar question shares it and it is the audit's CPU peak.
 * @returns {{n: number, m: number, d: Float64Array}}
 */
function zoneSeekerDists(zones, seekers) {
  const key = `zsd\u0000${universeKey(zones)}\u0000${seekers.length ? seekers[0] : ''}\u0000${seekers.length}`;
  const hit = S3_MEMO.get(key);
  if (hit !== undefined) return hit;
  const n = zones.length;
  const m = seekers.length;
  const sx = new Float64Array(m);
  const sy = new Float64Array(m);
  for (let j = 0; j < m; j++) { sx[j] = zones[seekers[j]].x; sy[j] = zones[seekers[j]].y; }
  const d = new Float64Array(n * m);
  for (let i = 0; i < n; i++) {
    const zx = zones[i].x;
    const zy = zones[i].y;
    const base = i * m;
    for (let j = 0; j < m; j++) d[base + j] = Math.hypot(zx - sx[j], zy - sy[j]);
  }
  const out = { n, m, d };
  S3_MEMO.set(key, out);
  return out;
}

/**
 * The radius the Choose radar is modelled at: the median distance between zones,
 * which splits this map most evenly averaged over seeker positions.
 */
function chooseRadiusM(zones) {
  const key = `choose\u0000${universeKey(zones)}`;
  const hit = S3_MEMO.get(key);
  if (hit !== undefined) return hit;
  const n = zones.length;
  if (n < 2) return QUARTER_MILE_M;          // deliberately not memoised: n<2 is cheap and rare
  const stride = n <= 400 ? 1 : Math.ceil(n / 400);
  const sample = [];
  for (let i = 0; i < n; i += stride) sample.push(zones[i]);
  const dists = [];
  for (let i = 0; i < sample.length; i++) {
    for (let j = i + 1; j < sample.length; j++) {
      dists.push(Math.hypot(sample[i].x - sample[j].x, sample[i].y - sample[j].y));
    }
  }
  const value = dists.length ? quantile(dists, 0.5) : QUARTER_MILE_M;
  S3_MEMO.set(key, value);
  return value;
}

/**
 * `"A"`, `"A and B"`, `"A, B and C"` — for lists short enough to print in full.
 * @param {string[]} items
 * @returns {string}
 */
export function s3Join(items) {
  const rows = Array.from(items);
  if (!rows.length) return '';
  if (rows.length === 1) return rows[0];
  return `${rows.slice(0, -1).join(', ')} and ${rows[rows.length - 1]}`;
}

/** The human label for a GEO_CATEGORIES key. */
function geoLabel(category) {
  for (const c of GEO_CATEGORIES) if (c.key === category) return c.label;
  return String(category).split('_').join(' ');
}

// English plurals the naive "+ s" rule gets wrong, for the labels printed here.
const S3_PLURAL = Object.freeze({
  library: 'libraries',
  water: 'bodies of water',
  high_speed_rail: 'high-speed rail lines',
  commercial_airport: 'commercial airports',
  foreign_consulate: 'foreign consulates',
  rail_station: 'rail stations',
});

/** The lower-case noun for a category, singular or plural to match `count`. */
function s3Noun(category, count) {
  const key = category || '';
  const singular = geoLabel(key).toLowerCase();
  if (count === 1) return singular;
  return Object.prototype.hasOwnProperty.call(S3_PLURAL, key) ? S3_PLURAL[key] : `${singular}s`;
}

/**
 * The exact Overpass selector behind a question, or a plain-words GTFS note.
 * Every kind `subjectOf` returns is answered here; the photo tables partition all
 * 18 photo ids (6 always-answerable, 7 counted, 2 polygon, 3 named below).
 */
function selectorFor(question) {
  const [kind, arg] = subjectOf(question);
  if (kind === 'osm_nearest' || kind === 'osm_distance' || kind === 'osm_tentacle'
      || kind === 'landmass' || kind === 'street') {
    const cat = question.geodataRef;
    for (const c of GEO_CATEGORIES) {
      if (c.key === cat) return c.selector.split('{{bbox}}').join('BBOX');
    }
    return `OpenStreetMap category \`${cat}\` (not queried on this run)`;
  }
  if (kind === 'gtfs_transit_line') {
    return 'GTFS: the set of routes serving any stop inside the zone circle';
  }
  if (kind === 'gtfs_name_length') return 'GTFS: character count of the clustered station name';
  if (kind === 'gtfs_metro_line') {
    return 'GTFS: routes whose route_type is one of 0, 1, 2, 5, 7, 11, 12 (rail-like)';
  }
  if (kind === 'admin') {
    return `relation["boundary"="administrative"] containing each zone centre, ${arg} ordinal`;
  }
  if (kind === 'border_line') {
    return 'relation["boundary"="administrative"]["admin_level"=N](BBOX); way(r); out count;';
  }
  if (kind === 'dem') {
    return 'elevation — needs a digital elevation model, which this pipeline does not carry';
  }
  if (kind === 'geom') return 'geometry only: straight-line distance between station icons';
  if (kind === 'photo') {
    let cat = Object.prototype.hasOwnProperty.call(S3_PHOTO_COUNT, question.id)
      ? S3_PHOTO_COUNT[question.id]
      : (Object.prototype.hasOwnProperty.call(S3_PHOTO_POLYGON, question.id)
        ? S3_PHOTO_POLYGON[question.id] : '');
    if (Array.isArray(cat)) [cat] = cat;
    if (S3_ALWAYS_PHOTOS.includes(question.id)) {
      return 'no data needed: answerable from anywhere';
    }
    if (cat) {
      for (const c of GEO_CATEGORIES) {
        if (c.key === cat) return c.selector.split('{{bbox}}').join('BBOX');
      }
    }
    if (question.id === 'photo.tree') {
      return 'node["natural"="tree"](BBOX); nwr["landuse"~"^(forest|grass|meadow)$"](BBOX);';
    }
    if (question.id === 'photo.train_platform') {
      return 'nwr["railway"="platform"](BBOX); nwr["public_transport"="platform"](BBOX);';
    }
    if (question.id === 'photo.tallest_mountain_visible_from_transit_station') {
      return 'node["natural"~"^(peak|volcano)$"]["name"](BBOX);';
    }
  }
}

/**
 * `[kind, argument]` naming the data that answers this question. The six
 * categories are closed (catalogue.js asserts their counts), so every question
 * resolves to a kind.
 */
function subjectOf(question) {
  const special = Object.prototype.hasOwnProperty.call(S3_SPECIAL_SUBJECT, question.id)
    ? S3_SPECIAL_SUBJECT[question.id] : null;
  if (special !== null) return special;
  if (question.category === 'photo') return ['photo', question.id];
  if (question.category === 'radar' || question.category === 'thermometer') return ['geom', null];
  if (question.category === 'matching') return ['osm_nearest', question.geodataRef];
  if (question.category === 'measuring') return ['osm_distance', question.geodataRef];
  if (question.category === 'tentacle') return ['osm_tentacle', question.geodataRef];
}

/**
 * `[features whose icon is inside the border, was this category queried]`.
 * The in-border test is on the representative point, not the raw Overpass
 * result: a polygon straddling the edge can have its icon outside the map.
 */
function inBorderPois(geo, category, bbox) {
  if (!geo.available || !category) return [[], false];
  const pois = geo.pois[category];
  if (pois === undefined || pois === null) return [[], false];
  return [pois.filter((p) => bboxContains(bbox, p.lat, p.lon)), true];
}

/**
 * How many features of a category sit inside a modestly larger border: two zone
 * radii or 250 m, whichever is larger.
 */
function marginCount(geo, category, bbox, radiusM) {
  if (!geo.available || !category) return 0;
  const pois = geo.pois[category];
  if (pois === undefined || pois === null) return 0;
  const margin = Math.max(2.0 * radiusM, 250.0);
  const big = bboxExpand(bbox, margin);
  let total = 0;
  for (const p of pois) if (bboxContains(big, p.lat, p.lon)) total++;
  return total;
}

/**
 * Total order over heterogeneous signature values, and their hash key: a type
 * tag then the value, strings JSON-quoted so no separator can be forged.
 * Iteration order is deterministic regardless of insertion order.
 */
function sigKey(v) {
  if (v === null || v === undefined) return 'null';
  const t = typeof v;
  if (t === 'number') return `n:${v}`;
  if (t === 'boolean') return v ? 'b:1' : 'b:0';
  if (t === 'string') return `s:${JSON.stringify(v)}`;
  if (Array.isArray(v)) return `a:[${v.map(sigKey).join(',')}]`;
  return `x:${JSON.stringify(v)}`;
}

/**
 * Signature value → number of zones carrying it, keyed by `sigKey`.
 * Sorted-stable by construction.
 * @returns {Map<string, number>}
 */
function s3Blocks(values) {
  /** @type {Map<string, number>} */
  const counter = new Map();
  for (const v of values) {
    const k = sigKey(v);
    counter.set(k, (counter.get(k) || 0) + 1);
  }
  return counter;
}

/** Quality of a yes/no question: a 50/50 split scores 1.0, a constant answer 0.0. */
function binaryQuality(pYes) {
  const p = Math.min(1.0, Math.max(0.0, pYes));
  return Math.min(p, 1.0 - p) / 0.5;
}

/** Quality of a multi-class answer: Shannon entropy over `log2(realised classes)`. */
function entropyQuality(blocks, n) {
  const live = Array.from(blocks).filter((b) => b > 0);
  if (live.length < 2 || n <= 0) return 0.0;
  let h = 0.0;
  for (const b of live) {
    const p = b / n;
    h -= p * Math.log2(p);
  }
  return Math.min(1.0, h / Math.log2(live.length));
}

// ── bisect, on ascending numeric arrays ───────────────────────────────────────

function bisectLeft(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}

function bisectRight(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (x < arr[mid]) hi = mid; else lo = mid + 1;
  }
  return lo;
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · ANSWER SIGNATURES
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Distance from each zone to the nearest zone with a different label, by x-sweep.
 * The proxy behind the administrative-border measuring questions; an upper bound
 * on the true distance to the boundary line.
 */
function nearestOtherLabelM(zones, labels) {
  const n = zones.length;
  const inf = Infinity;
  if (n < 2) return new Array(n).fill(inf);
  const order = [];
  for (let i = 0; i < n; i++) order.push(i);
  order.sort((a, b) => (zones[a].x - zones[b].x)
    || (zones[a].y - zones[b].y)
    || cmpStr(zones[a].zoneId, zones[b].zoneId));
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let p = 0; p < n; p++) { xs[p] = zones[order[p]].x; ys[p] = zones[order[p]].y; }
  const best = new Array(n).fill(inf);
  for (let pos = 0; pos < n; pos++) {
    const i = order[pos];
    const mine = labels[i];
    let b = inf;
    for (const step of [1, -1]) {
      let j = pos + step;
      while (j >= 0 && j < n) {
        if (Math.abs(xs[j] - xs[pos]) >= b) break;
        if (labels[order[j]] !== mine) {
          const d = Math.hypot(xs[j] - xs[pos], ys[j] - ys[pos]);
          if (d < b) b = d;
        }
        j += step;
      }
    }
    best[i] = b;
  }
  return best;
}

/**
 * The candidate set a tentacle question names, as `{label, xs, ys}` records. A
 * point feature carries one point; a metro line carries the positions of the
 * zones its route serves, capped at 64 by a fixed stride.
 */
function tentacleFeatures(question, zones, geo, gtfsFacts, proj) {
  const [kind] = subjectOf(question);
  if (kind === 'gtfs_metro_line') {
    const rail = new Set(gtfsFacts.metro_route_ids || []);
    /** @type {Map<string, Array<[number, number]>>} */
    const byRoute = new Map();
    for (const z of zones) {
      for (const rid of z.routeIds) {
        if (rail.has(rid)) {
          let bucket = byRoute.get(rid);
          if (bucket === undefined) { bucket = []; byRoute.set(rid, bucket); }
          bucket.push([z.x, z.y]);
        }
      }
    }
    const routes = gtfsFacts.routes || {};
    const out = [];
    for (const rid of Array.from(byRoute.keys()).sort(cmpStr)) {
      const pts = byRoute.get(rid);
      const stride = Math.max(1, Math.ceil(pts.length / 64));
      const row = routes[rid];
      const label = (row && row.label) ? row.label : rid;
      const kept = [];
      for (let i = 0; i < pts.length; i += stride) kept.push(pts[i]);
      out.push(makeFeature(String(label), kept));
    }
    return out;
  }
  const [pois] = inBorderPois(geo, question.geodataRef, geo.bbox);
  return pois.map((p) => makeFeature(p.name || geoLabel(question.geodataRef || ''),
    [proj.xy(p.lat, p.lon)]));
}

/** One tentacle candidate: a label plus its projected points, in typed arrays. */
function makeFeature(label, pts) {
  const xs = new Float64Array(pts.length);
  const ys = new Float64Array(pts.length);
  for (let i = 0; i < pts.length; i++) { xs[i] = pts[i][0]; ys[i] = pts[i][1]; }
  return { label, xs, ys };
}

/** Squared distance from `(x, y)` to the nearest point of a feature. */
function featureMinSq(f, x, y) {
  let best = Infinity;
  const { xs, ys } = f;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - x;
    const dy = ys[i] - y;
    const d = dx * dx + dy * dy;
    if (d < best) best = d;
  }
  return best;
}

/** Is any point of `f` within `reach` of `(x, y)`? */
function featureWithinSq(f, x, y, reachSq) {
  const { xs, ys } = f;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - x;
    const dy = ys[i] - y;
    if (dx * dx + dy * dy <= reachSq) return true;
  }
  return false;
}

/**
 * Can the hider in this zone answer this photo question? `null` = not evaluable.
 * The tables and the three ids at the end partition all 18 photo questions.
 */
function photoAnswer(questionId, zone, geo, gtfsFacts) {
  if (S3_ALWAYS_PHOTOS.includes(questionId)) return true;
  if (!geo.available) return null;
  const inv = geo.zoneInventory[zone.zoneId] || {};
  const hits = geo.zonePolygonHits[zone.zoneId] || {};

  const countRule = Object.prototype.hasOwnProperty.call(S3_PHOTO_COUNT, questionId)
    ? S3_PHOTO_COUNT[questionId] : null;
  if (countRule !== null) {
    const [category, minimum] = countRule;
    if (!Object.prototype.hasOwnProperty.call(inv, category)) return null;
    return inv[category] >= minimum;
  }

  const polygonRule = Object.prototype.hasOwnProperty.call(S3_PHOTO_POLYGON, questionId)
    ? S3_PHOTO_POLYGON[questionId] : null;
  if (polygonRule !== null) {
    if (!Object.prototype.hasOwnProperty.call(hits, polygonRule)) return null;
    return Boolean(hits[polygonRule]);
  }

  if (questionId === 'photo.tree') {
    if (!Object.prototype.hasOwnProperty.call(inv, 'tree')
        && !Object.prototype.hasOwnProperty.call(inv, 'green')
        && !Object.prototype.hasOwnProperty.call(hits, 'park')) return null;
    return Boolean((inv.tree || 0) || (inv.green || 0) || hits.park);
  }
  if (questionId === 'photo.train_platform') {
    // OSM tags bus stops public_transport=platform too, so gate on the feed's
    // route types: no rail mode, no train platform.
    if (!gtfsFacts.has_rail) return false;
    if (!Object.prototype.hasOwnProperty.call(inv, 'platform')) return null;
    return inv.platform >= 1;
  }
  if (questionId === 'photo.tallest_mountain_visible_from_transit_station') {
    if (!Object.prototype.hasOwnProperty.call(geo.counts, 'mountain')) return null;
    return (geo.counts.mountain || 0) > 0;
  }
}

/**
 * The per-zone answer signature for one question, in `zones` order. Photo
 * questions return the answer itself; seeker-dependent ones return the invariant
 * the answer is computed from (nearest-feature class, distance to nearest
 * instance, projected position, position plus candidate set) so
 * `survivalFractions` can use closed forms. `null` means the zone cannot answer.
 * Memoised on the zone universe.
 *
 * @param {Object} question   QuestionDef
 * @param {Array<Object>} zones
 * @param {Object} geo        GeoData
 * @param {Object} gtfsFacts  snake_case bundle from `gtfsQuestionFacts`
 * @param {Projection} proj
 * @returns {Array<*>}
 */
export function answerSignature(question, zones, geo, gtfsFacts, proj) {
  const key = `sig\u0000${question.id}\u0000${universeKey(zones)}`;
  const hit = S3_MEMO.get(key);
  if (hit !== undefined) return hit;
  const sig = buildSignature(question, zones, geo, gtfsFacts, proj);
  S3_MEMO.set(key, sig);
  return sig;
}

/** Builds the per-zone answer signature for one question, dispatching on its subject kind. */
function buildSignature(question, zones, geo, gtfsFacts, proj) {
  const n = zones.length;
  const [kind, arg] = subjectOf(question);

  if (kind === 'geom') return zones.map((z) => [z.x, z.y]);

  if (kind === 'osm_tentacle' || kind === 'gtfs_metro_line') {
    const feats = tentacleFeatures(question, zones, geo, gtfsFacts, proj);
    return zones.map((z) => [z.x, z.y, feats]);
  }

  if (kind === 'photo') return zones.map((z) => photoAnswer(question.id, z, geo, gtfsFacts));

  if (kind === 'gtfs_transit_line') {
    const byZone = gtfsFacts.routes_by_zone || {};
    return zones.map((z) => {
      const raw = byZone[z.zoneId] || z.routeIds;
      const rows = Array.from(raw).sort(cmpStr);
      return rows.length ? rows : null;      // empty list becomes null: "no routes" is its own signature
    });
  }

  if (kind === 'gtfs_name_length') {
    const lengths = gtfsFacts.station_name_lengths || {};
    return zones.map((z) => (Object.prototype.hasOwnProperty.call(lengths, z.zoneId)
      ? lengths[z.zoneId] : z.name.length));
  }

  if (kind === 'street') {
    // Streets are counted map-wide but not downloaded, so one class per zone.
    return zones.map((z) => ['street', z.zoneId]);
  }

  if (kind === 'landmass') {
    const [pois, queried] = inBorderPois(geo, 'coastline', geo.bbox);
    if (!queried) return new Array(n).fill(null);
    // No coastline inside the border ⇒ the whole map is one landmass.
    if (!pois.length) return new Array(n).fill('landmass:1');
    return new Array(n).fill(null);          // assembling real landmasses is out of scope
  }

  if (kind === 'admin') {
    const perZone = geo.admin.perZone || {};
    const ord = geo.admin.ordinals || {};
    if (ord[arg] === undefined || ord[arg] === null) return new Array(n).fill(null);
    return zones.map((z) => {
      const row = perZone[z.zoneId] || {};
      const v = row[arg];
      return v === undefined ? null : v;
    });
  }

  if (kind === 'border_line') {
    const levels = geo.admin.borderLevels || {};
    if (!levels[arg]) return new Array(n).fill(null);
    const ordinal = arg === 0 ? 1 : arg;
    const perZone = geo.admin.perZone || {};
    const labels = zones.map((z) => {
      const row = perZone[z.zoneId] || {};
      const v = row[ordinal];
      return v === undefined ? null : v;
    });
    const distinct = new Set();
    for (const lab of labels) if (lab) distinct.add(lab);
    // the line crosses the map, but no zone is on the far side
    if (distinct.size < 2) return new Array(n).fill(null);
    const dists = nearestOtherLabelM(zones, labels);
    return dists.map((d) => (Number.isFinite(d) ? rhu(d / 2.0, 1) : null));
  }

  if (kind === 'dem') return new Array(n).fill(null);

  if (kind === 'osm_nearest') {
    const [pois, queried] = inBorderPois(geo, question.geodataRef, geo.bbox);
    if (!queried || !pois.length) return new Array(n).fill(null);
    const px = new Float64Array(pois.length);
    const py = new Float64Array(pois.length);
    for (let i = 0; i < pois.length; i++) {
      const p = proj.xy(pois[i].lat, pois[i].lon);
      px[i] = p[0];
      py[i] = p[1];
    }
    const out = new Array(n);
    for (let zi = 0; zi < n; zi++) {
      const zx = zones[zi].x;
      const zy = zones[zi].y;
      let bestI = 0;
      let bestD = Infinity;
      for (let i = 0; i < px.length; i++) {
        const dx = zx - px[i];
        const dy = zy - py[i];
        const d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; bestI = i; }
      }
      out[zi] = bestI;
    }
    return out;
  }

  if (kind === 'osm_distance') {
    const [pois, queried] = inBorderPois(geo, question.geodataRef, geo.bbox);
    if (!queried || !pois.length) return new Array(n).fill(null);
    const px = new Float64Array(pois.length);
    const py = new Float64Array(pois.length);
    for (let i = 0; i < pois.length; i++) {
      const p = proj.xy(pois[i].lat, pois[i].lon);
      px[i] = p[0];
      py[i] = p[1];
    }
    const out = new Array(n);
    for (let zi = 0; zi < n; zi++) {
      const zx = zones[zi].x;
      const zy = zones[zi].y;
      let bestD = Infinity;
      for (let i = 0; i < px.length; i++) {
        const dx = zx - px[i];
        const dy = zy - py[i];
        const d = dx * dx + dy * dy;
        if (d < bestD) bestD = d;
      }
      out[zi] = rhu(Math.sqrt(bestD), 1);
    }
    return out;
  }

  return new Array(n).fill(null);
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · SURVIVAL — one definition, six closed forms
// ═══════════════════════════════════════════════════════════════════════════════

/** The radar radius, in metres. `radar.choose` resolves to this map's own median. */
function radiusM(question, zones) {
  if (question.param === null || question.param === undefined) return chooseRadiusM(zones);
  return question.param * M_PER_MILE;
}

/**
 * `surv(q, z)` for every zone: the hider's anonymity under one question.
 *
 *     surv(q, z) = (1/|S|) · Σ_s |{z' : a_q(z', s) == a_q(z, s)}| / n
 *
 * 1 means the question never separates you from anyone; 1/n identifies you
 * outright. One definition, six closed forms, none pairwise:
 *
 *   * matching    — nearest-feature class sizes and the seeker distribution over them.
 *   * measuring   — prefix sums over distance ranks; an exact tie is its own class.
 *   * radar       — `(1/|S|) Σ_s [k_s if within else n − k_s] / n`.
 *   * thermometer — the perpendicular bisector of the seeker's leg over eight
 *     fixed bearings (an interpretation).
 *   * tentacle    — `(in_reach, nearest candidate)`, both reach tests on the seeker.
 *   * photo       — seeker-independent: `surv = block_size / n`.
 *
 * @param {Object} question @param {Array<*>} signature
 * @param {Array<Object>} zones @param {number[]} seekers
 * @returns {number[]}
 */
export function survivalFractions(question, signature, zones, seekers) {
  const n = zones.length;
  if (n === 0) return [];
  if (!seekers.length) return new Array(n).fill(1.0);
  const cat = question.category;
  if (cat === 'matching') return survMatching(signature, n, seekers);
  if (cat === 'measuring') return survMeasuring(signature, n, seekers);
  if (cat === 'radar') return survRadar(question, zones, n, seekers);
  if (cat === 'thermometer') return survThermometer(question, zones, n, seekers);
  if (cat === 'tentacle') return survTentacle(question, signature, zones, n, seekers);
  if (cat === 'photo') {
    const blocks = s3Blocks(signature);
    return signature.map((v) => blocks.get(sigKey(v)) / n);
  }
}

/**
 * Closed form for a same-or-different question over equality classes. With class
 * sizes `c_j` and seeker counts `s_j`:
 * `surv_i = [T + s_i·(2c_i − n)] / (|S|·n)`, `T = Σ_j s_j·(n − c_j)`.
 */
function survMatching(signature, n, seekers) {
  const blocks = s3Blocks(signature);
  /** @type {Map<string, number>} */
  const seekerCounts = new Map();
  for (const s of seekers) {
    const k = sigKey(signature[s]);
    seekerCounts.set(k, (seekerCounts.get(k) || 0) + 1);
  }
  const totalSeekers = seekers.length;
  let T = 0.0;
  for (const k of Array.from(seekerCounts.keys()).sort(cmpStr)) {
    T += seekerCounts.get(k) * (n - (blocks.get(k) || 0));
  }
  const denom = totalSeekers * n;
  return signature.map((v) => {
    const k = sigKey(v);
    const c = blocks.get(k) || 0;
    const si = seekerCounts.get(k) || 0;
    return (T + si * (2 * c - n)) / denom;
  });
}

/**
 * Prefix sums over distance ranks. Three answer classes: a zone at exactly the
 * seeker's distance is its own class (`measuring_ties_are_their_own_answer`),
 * which keeps this in step with the concrete answers the dossiers print.
 * Verified against an O(n²·|S|) brute force.
 */
function survMeasuring(signature, n, seekers) {
  const values = signature.filter((v) => v !== null && v !== undefined);
  if (values.length < n) return new Array(n).fill(1.0);   // some zone cannot answer at all
  const ordered = Float64Array.from(values).sort();
  const seekerValues = seekers.map((s) => signature[s]).sort((a, b) => a - b);
  /** @type {Map<number, number>} */
  const counts = new Map();
  const distinct = [];
  for (const v of seekerValues) {
    if (!counts.has(v)) distinct.push(v);
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  distinct.sort((a, b) => a - b);

  const lowerTerms = [];   // seeker distance < hider's ⇒ hider is further
  const upperTerms = [];   // seeker distance > hider's ⇒ hider is closer
  const tieTerms = [];
  for (const v of distinct) {
    const left = bisectLeft(ordered, v);
    const right = bisectRight(ordered, v);
    const equal = right - left;
    const greater = n - right;
    lowerTerms.push(counts.get(v) * greater);   // seeker nearer ⇒ hider answers "further"
    upperTerms.push(counts.get(v) * left);      // seeker further ⇒ hider answers "closer"
    tieTerms.push(counts.get(v) * equal);       // exactly level ⇒ neither
  }

  const prefixLower = [0.0];
  for (const t of lowerTerms) prefixLower.push(prefixLower[prefixLower.length - 1] + t);
  const suffixUpper = new Array(distinct.length + 1).fill(0.0);
  for (let i = distinct.length - 1; i >= 0; i--) suffixUpper[i] = suffixUpper[i + 1] + upperTerms[i];

  const denom = seekers.length * n;
  return signature.map((v) => {
    const pos = bisectLeft(distinct, v);
    const exact = pos < distinct.length && distinct[pos] === v;
    let agree = prefixLower[pos] + suffixUpper[exact ? pos + 1 : pos];
    if (exact) agree += tieTerms[pos];
    return agree / denom;
  });
}

/** `k_s` zones inside the seeker's disc, `n − k_s` outside; average over seekers. */
function survRadar(question, zones, n, seekers) {
  const radius = radiusM(question, zones);
  const { m, d } = zoneSeekerDists(zones, seekers);
  const inside = new Uint8Array(n * m);
  const k = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    const base = i * m;
    for (let j = 0; j < m; j++) {
      if (d[base + j] <= radius) { inside[base + j] = 1; k[j]++; }
    }
  }
  const denom = m * n;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const base = i * m;
    let agree = 0;
    for (let j = 0; j < m; j++) agree += inside[base + j] ? k[j] : n - k[j];
    out[i] = agree / denom;
  }
  return out;
}

/**
 * Perpendicular-bisector half-planes, eight bearings, one sort per bearing.
 * "Hotter" is `z·u < s·u + L/2` for unit travel vector `u`, so projecting every
 * zone onto `u` turns the question into a prefix sum.
 */
function survThermometer(question, zones, n, seekers) {
  const leg = (question.param || 0.0) * M_PER_MILE;
  if (leg <= 0) return new Array(n).fill(1.0);
  const totals = new Float64Array(n);
  let trials = 0;
  for (const [ux, uy] of S3_BEARINGS) {
    const projZ = new Float64Array(n);
    for (let i = 0; i < n; i++) projZ[i] = zones[i].x * ux + zones[i].y * uy;
    const ordered = Float64Array.from(projZ).sort();
    const pairs = seekers.map((s) => {
      const thresh = zones[s].x * ux + zones[s].y * uy + leg / 2.0;
      return [thresh, bisectLeft(ordered, thresh)];
    });
    pairs.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    const thresholds = Float64Array.from(pairs, (p) => p[0]);
    const prefixK = new Float64Array(pairs.length + 1);
    for (let i = 0; i < pairs.length; i++) prefixK[i + 1] = prefixK[i] + pairs[i][1];
    const totalK = prefixK[pairs.length];
    const m = pairs.length;
    trials += m;
    for (let i = 0; i < n; i++) {
      const pos = bisectRight(thresholds, projZ[i]);
      const hotterSide = totalK - prefixK[pos];        // thresholds above p ⇒ hider hotter
      const colderSide = pos * n - prefixK[pos];       // thresholds at or below p
      totals[i] += hotterSide + colderSide;
    }
  }
  const denom = trials * n;
  return Array.from(totals, (t) => t / denom);
}

/** Flatten in-reach features into parallel typed arrays plus an owner index. */
function flattenFeatures(feats) {
  let total = 0;
  for (const f of feats) total += f.xs.length;
  const xs = new Float64Array(total);
  const ys = new Float64Array(total);
  const owner = new Int32Array(total);
  let w = 0;
  for (let fi = 0; fi < feats.length; fi++) {
    const f = feats[fi];
    for (let i = 0; i < f.xs.length; i++) {
      xs[w] = f.xs[i];
      ys[w] = f.ys[i];
      owner[w] = fi;
      w++;
    }
  }
  return { xs, ys, owner };
}

/** Both reach tests anchored on the seeker, then nearest candidate among those in reach. */
function survTentacle(question, signature, zones, n, seekers) {
  const reach = (question.param || 0.0) * M_PER_MILE;
  const feats = (signature.length && Array.isArray(signature[0]) && signature[0].length === 3)
    ? signature[0][2] : [];
  if (reach <= 0 || !feats.length) return new Array(n).fill(1.0);
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) { xs[i] = zones[i].x; ys[i] = zones[i].y; }
  const totals = new Float64Array(n);
  const reachSq = reach * reach;
  const classes = new Int32Array(n);
  for (const s of seekers) {
    const sx = zones[s].x;
    const sy = zones[s].y;
    const inReach = feats.filter((f) => featureWithinSq(f, sx, sy, reachSq));
    const flat = flattenFeatures(inReach);
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - sx;
      const dy = ys[i] - sy;
      if (dx * dx + dy * dy > reachSq) {
        classes[i] = -1;                       // "not within reach"
      } else if (!inReach.length) {
        classes[i] = -2;                       // nothing to be nearest to
      } else {
        let bestI = 0;
        let bestD = Infinity;
        for (let p = 0; p < flat.xs.length; p++) {
          const ex = flat.xs[p] - xs[i];
          const ey = flat.ys[p] - ys[i];
          const d = ex * ex + ey * ey;
          if (d < bestD) { bestD = d; bestI = flat.owner[p]; }
        }
        classes[i] = bestI;
      }
    }
    /** @type {Map<number, number>} */
    const sizes = new Map();
    for (let i = 0; i < n; i++) sizes.set(classes[i], (sizes.get(classes[i]) || 0) + 1);
    for (let i = 0; i < n; i++) totals[i] += sizes.get(classes[i]);
  }
  const denom = seekers.length * n;
  return Array.from(totals, (t) => t / denom);
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · CONCRETE ANSWERS — what a zone actually says, for the funnel and the threats
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * `[class key, human wording]` of the answer zone `hider` gives seeker `seeker`.
 * @param {Object} question @param {Array<*>} signature @param {Array<Object>} zones
 * @param {number} hider @param {number} seeker
 * @returns {[*, string]}
 */
export function s3Answer(question, signature, zones, hider, seeker) {
  const cat = question.category;
  const a = signature[hider];
  const b = signature[seeker];
  if (cat === 'matching') {
    if (a === null || a === undefined) return ['null', 'null — no such thing on this map'];
    return sigKey(a) === sigKey(b) ? ['yes', 'yes'] : ['no', 'no'];
  }
  if (cat === 'measuring') {
    if (a === null || a === undefined || b === null || b === undefined) {
      return ['null', 'null — no such thing on this map'];
    }
    if (a < b) return ['closer', 'closer'];
    if (a > b) return ['further', 'further'];
    return ['same', 'the same distance'];
  }
  if (cat === 'radar') {
    const radius = radiusM(question, zones);
    const d = Math.hypot(zones[hider].x - zones[seeker].x, zones[hider].y - zones[seeker].y);
    return d <= radius ? ['yes', 'yes'] : ['no', 'no'];
  }
  if (cat === 'thermometer') {
    const [ux, uy] = S3_BEARINGS[0];
    const leg = (question.param || 0.0) * M_PER_MILE;
    const thresh = zones[seeker].x * ux + zones[seeker].y * uy + leg / 2.0;
    const p = zones[hider].x * ux + zones[hider].y * uy;
    return p < thresh ? ['hotter', 'hotter'] : ['colder', 'colder'];
  }
  if (cat === 'photo') {
    if (a === null || a === undefined) return ['unknown', 'not evaluated'];
    return a ? ['photo', 'a photo'] : ['cannot', '“I cannot answer the question”'];
  }
  if (cat === 'tentacle') {
    const reach = (question.param || 0.0) * M_PER_MILE;
    const feats = (Array.isArray(a) && a.length === 3) ? a[2] : [];
    const sx = zones[seeker].x;
    const sy = zones[seeker].y;
    const hx = zones[hider].x;
    const hy = zones[hider].y;
    if (Math.hypot(hx - sx, hy - sy) > reach) return ['far', 'not within reach'];
    let bestLabel = null;
    let bestD = Infinity;
    for (const f of feats) {
      if (!featureWithinSq(f, sx, sy, reach * reach)) continue;
      const d = Math.sqrt(featureMinSq(f, hx, hy));
      if (d < bestD) { bestD = d; bestLabel = f.label; }
    }
    if (bestLabel === null) return ['none', 'nothing in reach to be nearest to'];
    return [['near', bestLabel], bestLabel];
  }
}

/**
 * The zone closest to the map's centre of mass — the funnel's standing seeker.
 * @param {Array<Object>} zones
 * @returns {number}
 */
export function s3ReferenceSeeker(zones) {
  if (!zones.length) return 0;
  let cx = 0;
  let cy = 0;
  for (const z of zones) { cx += z.x; cy += z.y; }
  cx /= zones.length;
  cy /= zones.length;
  let bestI = 0;
  let best = Infinity;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    const d = (z.x - cx) ** 2 + (z.y - cy) ** 2;
    if (d < best || (d === best && cmpStr(z.zoneId, zones[bestI].zoneId) < 0)) {
      best = d;
      bestI = i;
    }
  }
  return bestI;
}

/**
 * Renumber a partition: `[groupId, classKey]` pairs → dense group ids plus class
 * sizes, without O(k) string concatenation per zone per candidate.
 */
function refine(joint, classKeys, n) {
  /** @type {Map<string, number>} */
  const index = new Map();
  const next = new Int32Array(n);
  const sizes = [];
  for (let i = 0; i < n; i++) {
    const key = `${joint[i]}\u0000${classKeys[i]}`;
    let g = index.get(key);
    if (g === undefined) {
      g = sizes.length;
      index.set(key, g);
      sizes.push(0);
    }
    next[i] = g;
    sizes[g]++;
  }
  return { next, sizes };
}

/**
 * Greedily pick the k questions that break this map, and the resulting funnel.
 * Each step takes the question minimising the mean block size over `Z` once
 * appended to the picks, ties by `(cost, questionId)`. Answers are evaluated for
 * one standing seeker, the zone nearest the centre of mass, so the funnel names a
 * concrete sequence (`funnel_reference_seeker`).
 *
 * Returns `[questionIds, funnel]`: `funnel[0]` is `n`, `funnel[i]` the surviving
 * block size after the i-th question.
 *
 * @param {Array<Object>} questions   QuestionAudit rows
 * @param {Object<string, Array<*>>} signatures  questionId → signature
 * @param {Array<Object>} zones
 * @param {number} k
 * @param {{onProgress?: function(number, number, string): void}} [opts]
 * @returns {[string[], number[]]}
 */
export function globalQuestionOrder(questions, signatures, zones, k, opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const n = zones.length;
  const memoKey = `order\u0000${universeKey(zones)}\u0000${k}\u0000`
    + `${Object.keys(signatures).sort(cmpStr).join(',')}\u0000`
    + `${questions.map((q) => q.id).sort(cmpStr).join(',')}`;
  const hit = S3_MEMO.get(memoKey);
  if (hit !== undefined) return [Array.from(hit[0]), Array.from(hit[1])];
  if (n === 0 || k <= 0) return [[], [n]];

  /** @type {Map<string, Object>} */
  const defs = new Map();
  for (const q of QUESTIONS) defs.set(q.id, q);
  const ref = s3ReferenceSeeker(zones);
  /** @type {Array<[string, string[], number]>} */
  const usable = [];
  for (const audit of Array.from(questions).sort((a, b) => cmpStr(a.id, b.id))) {
    if (audit.status !== 'functional' && audit.status !== 'weak') continue;
    const sig = Object.prototype.hasOwnProperty.call(signatures, audit.id)
      ? signatures[audit.id] : undefined;
    const q = defs.get(audit.id);
    if (sig === undefined || q === undefined) continue;
    const classKeys = new Array(n);
    const seen = new Set();
    for (let i = 0; i < n; i++) {
      const key = sigKey(s3Answer(q, sig, zones, i, ref)[0]);
      classKeys[i] = key;
      seen.add(key);
    }
    if (seen.size < 2) continue;             // this question says the same thing everywhere
    usable.push([audit.id, classKeys, q.keep]);
  }

  const picked = [];
  const funnel = [n];
  let joint = new Int32Array(n);
  /** @type {Map<string, [string[], number]>} */
  const remaining = new Map();
  for (const [qid, classKeys, cost] of usable) remaining.set(qid, [classKeys, cost]);
  const steps = Math.min(k, remaining.size);
  for (let step = 0; step < steps; step++) {
    let best = null;                          // [meanBlock, cost, qid]
    let bestJoint = null;
    for (const qid of Array.from(remaining.keys()).sort(cmpStr)) {
      const [classKeys, cost] = remaining.get(qid);
      const { next, sizes } = refine(joint, classKeys, n);
      let sumSq = 0;
      for (const c of sizes) sumSq += c * c;
      const meanBlock = sumSq / n;
      const candidate = [meanBlock, cost, qid];
      if (best === null || cmpCandidate(candidate, best) < 0) {
        best = candidate;
        bestJoint = next;
      }
    }
    if (best === null || bestJoint === null) break;
    picked.push(best[2]);
    joint = bestJoint;
    funnel.push(Math.trunc(rhu(best[0])));
    remaining.delete(best[2]);
    if (onProgress) {
      const def = defs.get(best[2]);
      onProgress(step + 1, steps, `Ordering the questions: ${(def && def.label) || best[2]}`);
    }
  }

  S3_MEMO.set(memoKey, [picked, funnel]);
  return [Array.from(picked), Array.from(funnel)];
}

/** Lexicographic comparison over `(meanBlock, cost, qid)`. */
function cmpCandidate(a, b) {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return cmpStr(a[2], b[2]);
}

/**
 * Share of zones sharing each zone's joint signature over `questionIds`.
 * @param {string[]} questionIds
 * @param {Object<string, Array<*>>} signatures
 * @param {Array<Object>} zones
 * @returns {number[]}
 */
export function s3JointBlockShare(questionIds, signatures, zones) {
  const n = zones.length;
  if (n === 0) return [];
  /** @type {Map<string, Object>} */
  const defs = new Map();
  for (const q of QUESTIONS) defs.set(q.id, q);
  const ref = s3ReferenceSeeker(zones);
  let joint = new Int32Array(n);
  let sizes = [n];
  for (const qid of questionIds) {
    const sig = Object.prototype.hasOwnProperty.call(signatures, qid) ? signatures[qid] : undefined;
    const q = defs.get(qid);
    if (sig === undefined || q === undefined) continue;
    const classKeys = new Array(n);
    for (let i = 0; i < n; i++) classKeys[i] = sigKey(s3Answer(q, sig, zones, i, ref)[0]);
    const refined = refine(joint, classKeys, n);
    joint = refined.next;
    sizes = refined.sizes;
  }
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = sizes[joint[i]] / n;
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · QUESTION VIABILITY
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Quality in [0, 1], normalised per category (contract.md §5.1). Binary
 * categories score the balance of the yes/no split. Measuring always splits near
 * evenly, so it scores narrowing instead, renormalised so a clean halving is 1.0.
 * Tentacles score Shannon entropy over the classes they realise.
 */
function s3Quality(question, signature, zones, seekers) {
  const n = zones.length;
  if (n === 0 || !seekers.length) return 0.0;
  const cat = question.category;

  if (cat === 'matching') {
    if (signature.some((v) => v === null || v === undefined)) return 0.0;
    const blocks = s3Blocks(signature);
    let pYes = 0.0;
    for (const s of seekers) pYes += (blocks.get(sigKey(signature[s])) || 0) / n;
    return binaryQuality(pYes / seekers.length);
  }

  if (cat === 'measuring') {
    // Mean survival across zones, renormalised so a perfect halving is 1.0.
    if (signature.some((v) => v === null || v === undefined)) return 0.0;
    const values = survivalFractions(question, signature, zones, seekers);
    const meanSurv = values.length ? sumSorted(values) / n : 1.0;
    return Math.min(1.0, Math.max(0.0, (1.0 - meanSurv) / 0.5));
  }

  if (cat === 'radar') {
    const radius = radiusM(question, zones);
    const { m, d } = zoneSeekerDists(zones, seekers);
    let inside = 0;
    for (let i = 0; i < d.length; i++) if (d[i] <= radius) inside++;
    return binaryQuality(inside / (m * n));
  }

  if (cat === 'thermometer') {
    const leg = (question.param || 0.0) * M_PER_MILE;
    if (leg <= 0) return 0.0;
    let hot = 0;
    let trials = 0;
    for (const [ux, uy] of S3_BEARINGS) {
      const projZ = new Float64Array(n);
      for (let i = 0; i < n; i++) projZ[i] = zones[i].x * ux + zones[i].y * uy;
      projZ.sort();
      for (const s of seekers) {
        const thresh = zones[s].x * ux + zones[s].y * uy + leg / 2.0;
        hot += bisectLeft(projZ, thresh);
        trials += n;
      }
    }
    return trials ? binaryQuality(hot / trials) : 0.0;
  }

  if (cat === 'photo') {
    const evaluated = signature.filter((v) => v !== null && v !== undefined);
    if (!evaluated.length) return 0.0;
    let yes = 0;
    for (const v of evaluated) if (v) yes++;
    return binaryQuality(yes / evaluated.length);
  }

  if (cat === 'tentacle') {
    const reach = (question.param || 0.0) * M_PER_MILE;
    const feats = (signature.length && Array.isArray(signature[0])) ? signature[0][2] : [];
    if (reach <= 0 || !feats || !feats.length) return 0.0;
    const scores = [];
    const reachSq = reach * reach;
    const classes = new Int32Array(n);
    for (const s of seekers) {
      const sx = zones[s].x;
      const sy = zones[s].y;
      const inReach = feats.filter((f) => featureWithinSq(f, sx, sy, reachSq));
      const flat = flattenFeatures(inReach);
      for (let i = 0; i < n; i++) {
        const zx = zones[i].x;
        const zy = zones[i].y;
        if ((zx - sx) ** 2 + (zy - sy) ** 2 > reachSq) {
          classes[i] = -1;
        } else if (!inReach.length) {
          classes[i] = -2;
        } else {
          let bestI = 0;
          let bestD = Infinity;
          for (let p = 0; p < flat.xs.length; p++) {
            const ex = flat.xs[p] - zx;
            const ey = flat.ys[p] - zy;
            const d = ex * ex + ey * ey;
            if (d < bestD) { bestD = d; bestI = flat.owner[p]; }
          }
          classes[i] = bestI;
        }
      }
      /** @type {Map<number, number>} */
      const counter = new Map();
      for (let i = 0; i < n; i++) counter.set(classes[i], (counter.get(classes[i]) || 0) + 1);
      const sizes = Array.from(counter.values()).sort((a, b) => a - b);
      scores.push(entropyQuality(sizes, n));
    }
    return scores.length ? sumSorted(scores) / scores.length : 0.0;
  }
}

/** `min` / `max` without a spread; the zone universe can be large. */
function minOf(values) {
  let m = Infinity;
  for (const v of values) if (v < m) m = v;
  return m;
}

function maxOf(values) {
  let m = -Infinity;
  for (const v of values) if (v > m) m = v;
  return m;
}

/** `sum(sorted(values))` — sums in a fixed order so float rounding doesn't drift with input order. */
function sumSorted(values) {
  const s = Array.from(values).sort((a, b) => a - b);
  let total = 0.0;
  for (const v of s) total += v;
  return total;
}

/**
 * `[number of classes, smallest class, largest class]` for a partition signature.
 */
function blockSpan(signature) {
  const blocks = s3Blocks(signature);
  const sizes = Array.from(blocks.values()).sort((a, b) => a - b);
  if (!sizes.length) return [0, 0, 0];
  return [sizes.length, sizes[0], sizes[sizes.length - 1]];
}

/** A zone-count range such as `2–68`, or one number when both ends match. */
function zoneSpan(smallest, largest) {
  return smallest === largest ? num(smallest) : `${num(smallest)}–${num(largest)}`;
}

/** One always-visible row chip; `text` is already formatted. */
function fact(text, icon, variant = 'neutral', fill = null) {
  return { text, icon, variant, fill };
}

/** The borderline sentence for `extra` features just outside a modestly wider border. */
function marginSentence(extra, zoneRadius) {
  return `${num(extra)} ${extra === 1 ? 'sits' : 'sit'} just outside a border drawn `
    + `${num(Math.max(2 * zoneRadius, 250.0))} m wider, so this call is sensitive to where `
    + 'you draw the line.';
}

function capitalise(s) {
  return `${s.slice(0, 1).toUpperCase()}${s.slice(1)}`;
}

/**
 * '3 Miles' before '10 Miles': digit runs compare as integers, the rest casefolded,
 * the raw string last. (port of verdict.js `s4NaturalCmp`)
 */
function naturalCmp(a, b) {
  const key = (s) => {
    const k = s.split(/(\d+)/).map((p) => (/^\d+$/.test(p) ? [1, Number(p)] : [0, p.toLowerCase()]));
    k.push([0, s]);
    return k;
  };
  const ka = key(String(a));
  const kb = key(String(b));
  for (let i = 0; i < Math.min(ka.length, kb.length); i++) {
    const [ta, va] = ka[i];
    const [tb, vb] = kb[i];
    if (ta !== tb) return ta - tb;
    if (va !== vb) return typeof va === 'number' ? va - vb : cmpStr(va, vb);
  }
  return ka.length - kb.length;
}

const S3_CATEGORY_ORDER = Object.freeze([
  'matching', 'measuring', 'radar', 'thermometer', 'photo', 'tentacle',
]);

/**
 * Per-category question health for §07: status counts, `health` (functional plus half
 * of weak) and `risk` (dead plus degenerate) as shares of the category, and the dead or
 * degenerate questions. (port of deck.js `s4QuestionCategories`)
 * @param {Array<Object>} questions  QuestionAudit rows with final statuses
 * @returns {Array<Object>} QuestionCategory rows
 */
export function questionCategories(questions) {
  const rows = Array.from(questions || []);
  const order = Array.from(S3_CATEGORY_ORDER);
  const extra = [];
  for (const q of rows) {
    const c = String(q.category || '');
    if (!order.includes(c) && !extra.includes(c)) extra.push(c);
  }
  order.push(...extra.sort(cmpStr));
  const out = [];
  for (const category of order) {
    const members = rows.filter((q) => q.category === category);
    if (!members.length) continue;
    const counts = { functional: 0, weak: 0, degenerate: 0, dead: 0, unknown: 0 };
    for (const q of members) {
      if (Object.prototype.hasOwnProperty.call(counts, q.status)) counts[q.status] += 1;
    }
    const n = members.length;
    const gone = [];
    for (const q of members) {
      if (q.status !== 'dead' && q.status !== 'degenerate') continue;
      const label = String(q.label || '');
      if (gone.some((g) => g.label === label)) continue;
      gone.push({ id: q.id, label, status: q.status });
    }
    gone.sort((a, b) => naturalCmp(a.label, b.label));
    out.push({
      category,
      n,
      counts,
      health: (counts.functional + 0.5 * counts.weak) / n,
      risk: (counts.dead + counts.degenerate) / n,
      gone,
    });
  }
  return out;
}

/**
 * Give every question in the catalogue a status and a quality score. The status
 * rule differs per category:
 *   * matching  — N=0 dead, N=1 degenerate (always "yes"), N≥2 functional.
 *   * measuring — N=0 dead, N≥1 functional; one instance still cuts a clean ring.
 *   * radar     — never dead as a category. Degenerate at or above the station-set
 *     diameter, weak below the zone radius.
 *   * thermometer — dead above the map diameter, degenerate above 0.7× it (interpretation).
 *   * photo     — coverage over Z; dead only at 0 map-wide.
 *   * tentacle  — N=0 dead, N=1 degenerate, N≥2 with median in-reach ≥2 functional.
 *
 * Nothing returns `unaskable`: no question is barred by the map alone, and no
 * consumer branches on it. Every count is measured inside the border on the
 * feature's own icon, and a status that would flip under a modestly larger
 * border is marked `borderline`.
 *
 * @param {Object} size @param {Object} geo @param {Object} gtfsFacts
 * @param {Array<Object>} zones @param {Object} metrics @param {Object} border
 * @param {{onProgress?: function(number, number, string): void,
 *          onPreview?: function(string, Object): void}} [opts]
 * @returns {Array<Object>} QuestionAudit rows
 */
export function auditQuestions(size, geo, gtfsFacts, zones, metrics, border, opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  // A PREVIEW hook (CONTRACT.md §(d) "Previews"): one hint per judged question, in
  // catalogue order. Guarded, because a hook that throws must not take the audit down.
  const onPreview = typeof opts.onPreview === 'function' ? opts.onPreview : null;
  const n = zones.length;
  const proj = projFromZones(zones);
  const seekers = seekerSample(zones);
  const diameter = Number(metrics.diameterM || 0.0);
  const zoneRadius = Number(size.zoneRadiusM);
  const out = [];
  const catalogue = catalogueFor(size);
  const redundant = geo.available && Array.isArray(geo.redundantPairs) ? geo.redundantPairs : [];
  const mountainZero = geo.available
    && Object.prototype.hasOwnProperty.call(geo.counts || {}, 'mountain')
    && geo.counts.mountain === 0;

  for (let qi = 0; qi < catalogue.length; qi++) {
    const q = catalogue[qi];
    const [kind, arg] = subjectOf(q);
    const selector = selectorFor(q);
    const sig = answerSignature(q, zones, geo, gtfsFacts, proj);
    let quality = 0.0;
    /** @type {number|null} */ let instances = null;
    /** @type {number|null} */ let coverage = null;
    let borderline = false;
    let status = 'unknown';
    let lead = 'Not evaluated';
    let detail = '';
    /** @type {Array<Object>} */ let facts = [];
    /** @type {string|null} */ let degrade = null;
    /** @type {string|null} */ let interpId = null;
    /** @type {number|null} */ let marginN = null;

    // ── matching ──────────────────────────────────────────────────────────
    if (q.category === 'matching') {
      if (kind === 'osm_nearest') {
        const [pois, queried] = inBorderPois(geo, q.geodataRef, border.bbox);
        if (!queried) {
          status = 'unknown';
          ({ lead, detail, degrade } = notQueried(geo, s3Noun(q.geodataRef, 2)));
        } else {
          instances = pois.length;
          const margin = marginCount(geo, q.geodataRef, border.bbox, zoneRadius);
          borderline = (instances === 0 && margin >= 1) || (instances === 1 && margin >= 2);
          if (borderline) marginN = margin - instances;
          if (instances === 0) {
            status = 'dead';
            lead = `No ${s3Noun(q.geodataRef, 1)} inside the border`;
            detail = 'Out-of-border features do not exist for this game, so this question can never be answered here.';
          } else if (instances === 1) {
            status = 'degenerate';
            lead = `One ${s3Noun(q.geodataRef, 1)} inside the border`;
            detail = "Every zone's nearest is the same one, so the answer is always yes.";
          } else {
            quality = s3Quality(q, sig, zones, seekers);
            const [classes, smallest, largest] = blockSpan(sig);
            status = quality < 0.12 ? 'weak' : 'functional';
            lead = '';
            const verb = classes === 1 ? 'is' : 'are';
            facts = [
              fact(`${num(classes)} ${verb} someone's nearest`, 'location-dot'),
              fact(`${zoneSpan(smallest, largest)} zones per group`, 'layer-group'),
            ];
            detail = `${num(classes)} ${s3Noun(q.geodataRef, classes)} ${verb} the nearest to at least `
              + `one zone, and those cells hold ${zoneSpan(smallest, largest)} zones each.`;
          }
          if (marginN !== null) detail = `${detail} ${marginSentence(marginN, zoneRadius)}`;
        }
      } else if (kind === 'gtfs_transit_line') {
        const routes = Number(metrics.routes || 0);
        instances = routes;
        const [classes] = blockSpan(sig);
        if (routes === 0) {
          status = 'dead';
          lead = 'No routes serve this map';
        } else if (routes === 1) {
          status = 'degenerate';
          lead = 'One route serves the whole map';
          detail = "Everyone's nearest transit line is it.";
        } else {
          // Scored like any matching question: the rulebook's only precondition is
          // timing (aboard and moving), and Curse of the Urban Explorer must be
          // drawn and played, so it is scored, not `unaskable`.
          quality = s3Quality(q, sig, zones, seekers);
          status = quality < 0.12 ? 'weak' : 'functional';
          lead = status === 'functional' ? 'Cuts hard when it lands' : 'Almost always answers no';
          facts = [fact(`${num(classes)} route sets`, 'route'), fact('from moving transit only', 'bus')];
          detail = `${num(classes)} distinct route sets among ${num(routes)} routes.`
            + (status === 'weak' ? " A no eliminates only the seeker's own set." : '');
        }
      } else if (kind === 'gtfs_name_length') {
        const [classes, , largest] = blockSpan(sig);
        instances = classes;
        if (classes < 2) {
          status = 'degenerate';
          lead = 'Every station name on this map is the same length';
        } else {
          quality = s3Quality(q, sig, zones, seekers);
          status = quality < 0.12 ? 'weak' : 'functional';
          lead = '';
          facts = [
            fact(`${num(classes)} name lengths`, 'text-width'),
            fact(`largest shares ${num(largest)} zones`, 'layer-group'),
          ];
          detail = `${num(classes)} distinct station-name lengths across ${num(n)} zones, `
            + `the largest sharing ${num(largest)} zones.`;
        }
      } else if (kind === 'street') {
        const counted = geo.available
          ? (geo.counts.street === undefined ? null : geo.counts.street)
          : null;
        if (counted === null) {
          status = 'unknown';
          ({ lead, detail, degrade } = notQueried(geo, 'streets and paths'));
        } else if (counted === 0) {
          status = 'dead';
          lead = 'No mapped street or path inside the border';
        } else {
          instances = counted;
          quality = s3Quality(q, sig, zones, seekers);
          status = quality < 0.12 ? 'weak' : 'functional';
          lead = '';
          facts = [
            fact('one nearest per zone', 'road'),
            fact('weakest matching question', 'arrow-down-short-wide', 'warning'),
          ];
          detail = 'Effectively one nearest per zone, so the answer is almost always no. Live, '
            + 'but the weakest matching question on this map.';
        }
      } else if (kind === 'landmass') {
        const [pois, queried] = inBorderPois(geo, 'coastline', border.bbox);
        if (!queried) {
          status = 'unknown';
          ({ lead, detail, degrade } = notQueried(geo, 'coastline'));
        } else if (!pois.length) {
          status = 'degenerate';
          instances = 1;
          lead = 'No coastline inside the border';
          detail = 'The whole map is one landmass, so the answer is always yes.';
        } else if (pois.every((p) => (p.tags || {}).derived)) {
          // Every shore was derived from a water body larger than the map, so
          // the water bounds the map rather than splitting it.
          status = 'degenerate';
          instances = 1;
          lead = 'The only shore bounds the map';
          detail = 'It belongs to a water body larger than the map, so it bounds the map rather '
            + 'than splitting it: the land is one landmass and the answer is always yes.';
        } else {
          status = 'unknown';
          instances = pois.length;
          degrade = 'no_result';
          lead = 'Landmasses not assembled';
          detail = 'Coastline crosses the border, so the map spans more than one landmass; '
            + 'assembling landmasses from coastline ways is out of scope here.';
        }
      } else if (kind === 'admin') {
        ({ status, instances, quality, lead, detail, facts, degrade } = adminMatching(
          q, arg, sig, geo, zones, seekers));
      }

    // ── measuring ─────────────────────────────────────────────────────────
    } else if (q.category === 'measuring') {
      if (kind === 'osm_distance') {
        const [pois, queried] = inBorderPois(geo, q.geodataRef, border.bbox);
        if (!queried) {
          status = 'unknown';
          ({ lead, detail, degrade } = notQueried(geo, s3Noun(q.geodataRef, 2)));
        } else {
          instances = pois.length;
          const margin = marginCount(geo, q.geodataRef, border.bbox, zoneRadius);
          borderline = instances === 0 && margin >= 1;
          if (borderline) marginN = margin;
          if (instances === 0) {
            status = 'dead';
            lead = `No ${s3Noun(q.geodataRef, 1)} inside the border`;
            detail = 'This question can never be answered here.';
            if (marginN !== null) detail = `${detail} ${marginSentence(marginN, zoneRadius)}`;
          } else {
            quality = s3Quality(q, sig, zones, seekers);
            const values = sig.filter((v) => v !== null && v !== undefined);
            const lo = values.length ? minOf(values) : 0.0;
            const hi = values.length ? maxOf(values) : 0.0;
            status = quality < 0.30 ? 'weak' : 'functional';
            lead = '';
            facts = [fact(`${milesRange(lo, hi)} to nearest`, 'ruler-horizontal')];
            detail = `The zones sit ${milesRange(lo, hi)} from the nearest one.`;
            if (instances === 1 && status === 'functional') {
              facts.push(fact('one clean ring', 'bullseye', 'success'));
              detail += ' A single instance is not a weakness here: one clean ring is among the '
                + 'strongest measuring questions there is.';
            }
          }
        }
      } else if (kind === 'border_line') {
        ({ status, instances, quality, lead, detail, facts, degrade, interpId } = borderMeasuring(
          q, arg, sig, geo, zones, seekers));
      } else if (kind === 'dem') {
        status = 'unknown';
        degrade = 'no_dem';
        lead = 'Probably works on real terrain';
        detail = 'Elevation needs a digital elevation model this pipeline deliberately does not '
          + 'carry. It is reported as not evaluated rather than guessed.';
      }

    // ── radar ─────────────────────────────────────────────────────────────
    } else if (q.category === 'radar') {
      const radius = radiusM(q, zones);
      quality = s3Quality(q, sig, zones, seekers);
      const table = metrics.radarHitRate || {};
      const hit = table[radius] === undefined ? null : table[radius];
      if (diameter && radius >= diameter) {
        status = 'degenerate';
        lead = '';
        facts = [fact(`${miles(radius)} wider than the ${miles(diameter)} map`, 'expand')];
        detail = `${miles(radius)} is wider than the map's ${miles(diameter)} diameter, so the `
          + 'answer is always yes.';
      } else if (radius < zoneRadius) {
        status = 'weak';
        lead = `Smaller than one ${miles(zoneRadius)} hiding zone`;
        facts = [fact('endgame tool', 'crosshairs')];
        detail = `${miles(radius)} is smaller than the ${miles(zoneRadius)} hiding-zone radius, `
          + 'so the disc cannot even cover one zone. This is an endgame tool, not a search tool.';
      } else {
        status = quality < 0.25 ? 'weak' : 'functional';
        if (q.param === null || q.param === undefined) {
          lead = `Sharpest choice here ≈ ${miles(radius)}`;
          facts = [fact('seekers pick the radius', 'sliders')];
          detail = 'The seekers name the distance, so this radar can always be answered. On this map '
            + `the sharpest choice is about ${miles(radius)}, which splits the zone set closest `
            + 'to evenly.';
        } else if (hit === null) {
          lead = `A ${miles(radius)} disc covers part of the map's station pairs`;
        } else {
          lead = '';
          facts = [fact(`disc covers ${pct(hit)} of station pairs`, 'bullseye', 'neutral', fillPct(hit))];
          detail = `A ${miles(radius)} disc covers ${pct(hit)} of the map's station pairs.`;
        }
      }

    // ── thermometer ───────────────────────────────────────────────────────
    } else if (q.category === 'thermometer') {
      const leg = (q.param || 0.0) * M_PER_MILE;
      quality = s3Quality(q, sig, zones, seekers);
      if (diameter && leg > diameter) {
        status = 'dead';
        interpId = 'thermometer_beyond_map';
        lead = `A ${miles(leg)} leg is longer than the map`;
        detail = `The map's diameter is ${miles(diameter)}, so the seekers cannot travel the leg `
          + 'without leaving the map. The rulebook does not say what happens beyond the border.';
      } else if (diameter && leg > THERMO_DEGENERATE_SHARE * diameter) {
        status = 'degenerate';
        interpId = 'thermometer_beyond_map';
        lead = `A ${miles(leg)} leg is over ${num(THERMO_DEGENERATE_SHARE, 1)} of the map`;
        detail = `The map's diameter is ${miles(diameter)}, so the seekers end up outside the zone `
          + 'set and the answer stops depending on where you are.';
      } else {
        status = quality < 0.20 ? 'weak' : 'functional';
        lead = `A ${miles(leg)} leg splits the map`;
        detail = "The split runs through the perpendicular bisector of the seekers' move, "
          + 'averaged over eight bearings.';
      }

    // ── photo ─────────────────────────────────────────────────────────────
    } else if (q.category === 'photo') {
      const evaluated = sig.filter((v) => v !== null && v !== undefined);
      if (!evaluated.length) {
        status = 'unknown';
        ({ lead, detail, degrade } = notQueried(geo, 'photo subject'));
      } else {
        let yes = 0;
        for (const v of evaluated) if (v) yes++;
        coverage = yes / evaluated.length;
        quality = s3Quality(q, sig, zones, seekers);
        if (coverage <= 0.0) {
          status = 'dead';
          lead = 'No zone contains the subject';
          detail = 'Every hider answers “I cannot answer the question”.';
        } else if (coverage >= 1.0) {
          status = 'degenerate';
          lead = 'Answerable from any zone';
          facts = [fact('photo still shows something', 'camera')];
          detail = 'As a locational question it carries no information.';
        } else if (coverage < 0.15 || coverage > 0.85) {
          status = 'weak';
          lead = 'One branch is rare';
        } else {
          status = 'functional';
          lead = 'Both answers are worth buying';
        }
        if (evaluated.length < n) {
          facts.push(fact(`partial · ${num(evaluated.length)} of ${num(n)} zones`,
            'circle-half-stroke', 'warning'));
          detail = `${detail} Evaluated for ${num(evaluated.length)} of ${num(n)} zones; the rest `
            + 'had no OpenStreetMap coverage for the subject.';
        }
        if (q.id === 'photo.train_platform' && !gtfsFacts.has_rail) {
          const railOsm = geo.counts.rail_station === undefined ? 0 : geo.counts.rail_station;
          lead = 'Every route in this feed is a bus';
          detail = 'No zone has a train platform to photograph, so every hider answers “I cannot '
            + 'answer the question”.';
          if (railOsm) {
            detail += ` OpenStreetMap does show ${num(railOsm)} railway `
              + `station${railOsm === 1 ? '' : 's'} inside the border; agree `
              + 'in advance whether an intercity platform your transit map does '
              + 'not draw counts.';
          }
        }
      }

    // ── tentacle ──────────────────────────────────────────────────────────
    } else if (q.category === 'tentacle') {
      const feats = (sig.length && Array.isArray(sig[0]) && sig[0].length === 3) ? sig[0][2] : [];
      const reach = (q.param || 0.0) * M_PER_MILE;
      if (kind === 'gtfs_metro_line') {
        if (!gtfsFacts.has_rail) {
          status = 'dead';
          instances = 0;
          lead = 'Every route in this feed is a bus';
          detail = "The rulebook's metro lines are the coloured rail lines a map app draws, so "
            + 'this question has nothing to name here.';
        } else if (!feats.length) {
          status = 'unknown';
          degrade = 'no_result';
          lead = 'No rail line reaches a zone';
          detail = 'This feed has rail routes, but none of them reaches a candidate zone, so no '
            + 'line position could be derived.';
        } else {
          ({ status, instances, quality, lead, detail, facts, interpId } = tentacleVerdict(
            q, sig, feats, zones, seekers, n, reach));
        }
      } else {
        const [pois, queried] = inBorderPois(geo, q.geodataRef, border.bbox);
        const label = s3Noun(q.geodataRef, 2);
        if (!queried) {
          status = 'unknown';
          ({ lead, detail, degrade } = notQueried(geo, label));
        } else {
          instances = pois.length;
          const margin = marginCount(geo, q.geodataRef, border.bbox, zoneRadius);
          borderline = (instances === 0 && margin >= 1) || (instances === 1 && margin >= 2);
          if (borderline) marginN = margin - instances;
          if (instances === 0) {
            status = 'dead';
            lead = `No ${s3Noun(q.geodataRef, 1)} inside the border`;
          } else if (instances === 1) {
            status = 'degenerate';
            lead = `One ${s3Noun(q.geodataRef, 1)} inside the border`;
            facts = [fact('two radars at twice the price', 'clone')];
            detail = 'The question collapses into the intersection of two radars, for twice a '
              + "radar's price.";
          } else {
            ({ status, instances, quality, lead, detail, facts, interpId } = tentacleVerdict(
              q, sig, feats, zones, seekers, n, reach));
          }
          if (marginN !== null) detail = `${detail} ${marginSentence(marginN, zoneRadius)}`;
        }
      }
    }

    if (status === 'dead' && mountainZero && (q.geodataRef === 'mountain'
        || q.id === 'photo.tallest_mountain_visible_from_transit_station')) {
      facts.push(fact('a map app may label a hill', 'mountain'));
      detail = `${detail} No named peak or volcano is mapped inside the border. A map app may `
        + 'still label a hill from its own gazetteer, so check one before writing this '
        + 'question off.';
    }
    if (q.category === 'matching' && q.geodataRef) {
      for (const p of redundant) {
        const other = p.a === q.geodataRef ? p.bLabel : (p.b === q.geodataRef ? p.aLabel : null);
        if (other === null) continue;
        facts.push(fact(`same answer as ${other}`, 'clone', 'warning'));
        detail = `${detail} ${p.aLabel} and ${p.bLabel} each have exactly one instance on this `
          + `map and their icons are ${num(p.distanceM)} m apart, so the two matching questions `
          + 'are the same bit of information bought twice.';
      }
    }
    if (status === 'unknown' && degrade === null) degrade = 'not_evaluated';
    detail = detail.trim();

    out.push({
      id: q.id,
      category: q.category,
      label: q.label,
      text: q.text,
      status,
      quality: rhu(Math.min(1.0, Math.max(0.0, quality)), 4),
      instances,
      coverage: coverage === null ? null : rhu(coverage, 4),
      selector,
      why: explainText(lead, detail),
      explain: { lead, detail },
      facts,
      degrade,
      interpId,
      marginCount: marginN,
      survMean: null,
      borderline,
      // Card price from the catalogue definition, so `#questions` carries real numbers.
      draw: q.draw,
      keep: q.keep,
    });
    if (onProgress) onProgress(qi + 1, catalogue.length, `Checking question: ${q.label}`);
    if (onPreview) {
      // Read back off `out`, so the hint can never disagree with the row just pushed.
      // `status` is final here: `scoreZones` fills `survMean` only.
      const row = out[out.length - 1];
      try {
        onPreview('rules:question',
          { id: row.id, label: row.label, category: row.category, status: row.status });
      } catch { /* a hint, nothing more */ }
    }
  }
  return out;
}

/**
 * Explain an `unknown` from a missing map layer or key without pretending it is a zero.
 * @returns {{lead: string, detail: string, degrade: string}}
 */
function notQueried(geo, what) {
  if (!geo.available) {
    return {
      lead: `${capitalise(what)} not counted`,
      detail: 'The OpenStreetMap layer was not available on this run. Not evaluated, which is '
        + 'not the same as none.',
      degrade: 'osm_unavailable',
    };
  }
  return {
    lead: `${capitalise(what)} not queried`,
    detail: 'This question is not evaluated on this run. Not evaluated is not the same as none.',
    degrade: 'osm_not_queried',
  };
}

/** The `unknown` row for an administrative question whose country is not resolved. */
function countryUnresolved(geo, subject, target) {
  return {
    status: 'unknown',
    instances: null,
    quality: 0.0,
    lead: `${subject} not checked`,
    detail: (geo.available
      ? "The map's country could not be resolved, "
      : 'The OpenStreetMap layer was not available on this run, ')
      + `so no ${target}. Administrative levels are never guessed.`,
    facts: [],
    degrade: geo.available ? 'country_unresolved' : 'osm_unavailable',
    interpId: null,
  };
}

/**
 * Status for one of the four administrative-division matching questions.
 */
function adminMatching(q, ordinal, sig, geo, zones, seekers) {
  const word = Object.prototype.hasOwnProperty.call(S3_ORDINAL_WORD, ordinal)
    ? S3_ORDINAL_WORD[ordinal] : String(ordinal);
  if (!geo.available || geo.admin.source === 'unknown') {
    return countryUnresolved(geo, `${capitalise(word)} division`,
      'administrative level could be assigned to this ordinal');
  }
  const raw = (geo.admin.ordinals || {})[ordinal];
  const level = raw === undefined ? null : raw;
  if (level === null) {
    return {
      status: 'unknown',
      instances: null,
      quality: 0.0,
      lead: '',
      detail: 'This country has none inside the map, so the question is not evaluated rather '
        + 'than counted as a wasted draw.',
      facts: [],
      degrade: 'no_division',
    };
  }
  const names = Array.from(new Set(sig.filter((v) => v))).sort(cmpStr);
  if (!names.length) {
    return {
      status: 'unknown',
      instances: 0,
      quality: 0.0,
      lead: `${capitalise(word)} division not read`,
      detail: `Level ${num(level)} divisions exist in this country, but no zone centre fell inside one.`,
      facts: [],
      degrade: 'no_result',
    };
  }
  if (names.length === 1) {
    return {
      status: 'degenerate',
      instances: 1,
      quality: 0.0,
      lead: `The whole map is inside ${names[0]}`,
      detail: `Every zone's ${word} division is the same, so the answer is always yes.`,
      facts: [],
      degrade: null,
    };
  }
  const quality = s3Quality(q, sig, zones, seekers);
  const [, smallest, largest] = blockSpan(sig);
  const shown = names.slice(0, 4);
  const more = names.length - shown.length;
  const facts = shown.map((name) => fact(name, 'map-pin'));
  if (more > 0) facts.push(fact(`+${num(more)} more`, 'ellipsis'));
  facts.push(fact(`${zoneSpan(smallest, largest)} zones per group`, 'layer-group'));
  return {
    status: quality < 0.12 ? 'weak' : 'functional',
    instances: names.length,
    quality,
    lead: '',
    detail: `${shown.join(', ')}${more > 0 ? ` and ${num(more)} more` : ''}; the groups hold `
      + `${zoneSpan(smallest, largest)} zones.`,
    facts,
    degrade: null,
  };
}

/**
 * Status for International / 1st / 2nd administrative division border questions.
 */
function borderMeasuring(q, ordinal, sig, geo, zones, seekers) {
  const word = Object.prototype.hasOwnProperty.call(S3_ORDINAL_WORD, ordinal)
    ? S3_ORDINAL_WORD[ordinal] : String(ordinal);
  const subject = ordinal === 0 ? 'international border' : `${word} administrative division border`;
  const base = { facts: [], degrade: null, interpId: null };
  if (!geo.available || geo.admin.source === 'unknown') {
    return countryUnresolved(geo, capitalise(subject), 'boundary level could be checked');
  }
  const ordinals = geo.admin.ordinals || {};
  const levels = geo.admin.borderLevels || {};
  if (ordinal && (ordinals[ordinal] === undefined || ordinals[ordinal] === null)) {
    return {
      ...base,
      status: 'unknown',
      instances: null,
      quality: 0.0,
      lead: '',
      detail: 'There is no such boundary to measure to.',
      degrade: 'no_division',
    };
  }
  if (!Object.prototype.hasOwnProperty.call(levels, ordinal)) {
    return {
      ...base,
      status: 'unknown',
      instances: null,
      quality: 0.0,
      lead: 'Boundary audit returned nothing',
      detail: 'The boundary-crossing audit did not return a result for this level.',
      degrade: 'no_result',
    };
  }
  if (!levels[ordinal]) {
    return {
      ...base,
      status: 'dead',
      instances: 0,
      quality: 0.0,
      lead: `No ${subject} crosses the map`,
      detail: 'This question can never be answered here. The matching twin of this question can still be alive: '
        + 'being inside one division is not the same as being near its edge.',
    };
  }
  const article = ordinal === 0 ? 'An' : 'A';
  if (sig.every((v) => v === null || v === undefined)) {
    return {
      ...base,
      status: 'unknown',
      instances: 1,
      quality: 0.0,
      lead: 'Measure this one by hand',
      detail: `${article} ${word} boundary line does cross the map, but every zone centre sits on `
        + 'the same side of it, so the distance to it could not be derived from the zone set. '
        + 'Treat it as live.',
      degrade: 'no_result',
    };
  }
  const quality = s3Quality(q, sig, zones, seekers);
  const values = sig.filter((v) => v !== null && v !== undefined);
  const lo = values.length ? minOf(values) : 0.0;
  const hi = values.length ? maxOf(values) : 0.0;
  return {
    ...base,
    status: quality < 0.30 ? 'weak' : 'functional',
    instances: 1,
    quality,
    lead: `${article} ${subject} crosses the map`,
    detail: 'Distance to it is approximated by the distance to the nearest zone in a different '
      + `division, which runs ${milesRange(lo, hi)}: an upper bound on the true distance.`,
    facts: [fact(`${milesRange(lo, hi)} to nearest`, 'ruler-horizontal')],
    interpId: 'admin_border_distance_proxy',
  };
}

/**
 * N≥2 tentacles: functional when the tentacle usually has more than one arm.
 */
function tentacleVerdict(q, sig, feats, zones, seekers, n, reach) {
  const reachSq = reach * reach;
  const inReachCounts = [];
  for (const z of zones) {
    let c = 0;
    for (const f of feats) if (featureWithinSq(f, z.x, z.y, reachSq)) c++;
    inReachCounts.push(c);
  }
  const medianArms = inReachCounts.length ? quantile(inReachCounts, 0.5) : 0;
  const quality = s3Quality(q, sig, zones, seekers);
  let covered = 0;
  for (const c of inReachCounts) if (c >= 1) covered++;
  covered = n ? covered / n : 0.0;
  if (medianArms >= 2) {
    return {
      status: 'functional',
      instances: feats.length,
      quality,
      lead: '',
      detail: `The median zone has ${num(medianArms)} within ${miles(reach)}, so the `
        + 'answer names one of several.',
      facts: [fact(`${num(medianArms)} within ${miles(reach)} · median zone`,
        'arrows-split-up-and-left')],
      interpId: null,
    };
  }
  const arms = medianArms < 1 ? 'none' : num(medianArms);
  return {
    status: 'weak',
    instances: feats.length,
    quality,
    lead: '',
    detail: `The median zone has ${arms} within ${miles(reach)} and only ${pct(covered)} of zones `
      + 'have any, so the answer usually repeats a radar for twice the cards.',
    facts: [
      fact(`${arms} within ${miles(reach)} · median zone`, 'arrows-split-up-and-left'),
      fact(`${pct(covered)} of zones have one in reach`, 'arrows-split-up-and-left', 'neutral',
        fillPct(covered)),
    ],
    interpId: 'tentacle_weak_is_a_radar',
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · CURSE DECK AUDIT
// ═══════════════════════════════════════════════════════════════════════════════

// Plain-words predicate for each curse, printed next to the count.
const S3_CURSE_PREDICATE_WORDS = Object.freeze({
  bridge: 'OSM: way["bridge"]["bridge"!="no"] carrying ["highway"] or ["railway"], '
    + 'covered ones included (BBOX)',
  water: 'OSM: natural=water, landuse=reservoir|basin and waterway=river|canal, pools '
    + 'excluded, named or not (BBOX)',
  car_street: 'OSM: streets open to cars (BBOX)',
  grocery: 'OSM: shop=supermarket|greengrocer|convenience|grocery|farm (BBOX)',
  shop: 'OSM: shop=* (BBOX)',
  cuisine: "OSM: restaurants tagged with a single foreign country's cuisine (BBOX)",
  cairn_terrain: 'OSM: natural=scree|bare_rock|beach|shingle|wood (BBOX)',
  print_source: 'OSM: shop=newsagent|books|kiosk|stationery (BBOX)',
  tumble_ground: 'OSM: leisure=pitch|playground|recreation_ground|garden|nature_reserve (BBOX)',
  building: 'OSM: way["building"] (BBOX)',
  travel_agent_stop: 'OSM: parks, gardens, playgrounds, libraries, places of worship, '
    + 'marketplaces, town halls and pedestrian streets (BBOX)',
  animal_habitat: 'OSM: parks, nature reserves, forest/grass/meadow landuse and named water (BBOX)',
  u_turn: 'GTFS: share of stops with a second route, and the wait for a departure on a '
    + 'different route',
  // ── Expansion Pack Vol. 1 keys, read only by auditExpansionCurses ──
  commercial_airport: 'OSM: aeroway=aerodrome carrying an IATA code (BBOX); an airport beyond '
    + 'the border is not counted',
  distance_gate: "Geometry: the card's casting distance for this game size (the shorter of its "
    + 'mile and kilometre printings) against the farthest apart the two sides can be on this '
    + "map: the stations' diameter plus a hiding-zone radius at each end, or the border's "
    + 'diagonal plus one hiding-zone radius if longer',
  fruit_source: 'OSM: shop=supermarket|greengrocer|farm and amenity=marketplace; convenience '
    + 'stores and shop=grocery left out (BBOX)',
  historic_structure: 'OSM: historic=* values that name a building or structure, standing or '
    + 'ruined, or a fixed marker or monument (castles, churches, houses, ruins, memorials, wayside '
    + 'crosses, boundary stones, historic=yes and more); archaeological sites, earthworks, routes '
    + 'and movable objects left out (BBOX)',
  museum: 'OSM: tourism=museum, named ones only (BBOX)',
  post_office: 'OSM: amenity=post_office, and any object tagged '
    + 'post_office=bureau|post_annex|post_partner (counters in shops and offices); post boxes '
    + 'and sorting depots are not counted, and opening hours are not checked (BBOX)',
  retail_shop: 'OSM: shop=* except service shops (hairdressers, beauty and massage salons, '
    + 'tattooists, repairers, laundries, tailors, locksmiths, rentals, agents, ticket sellers, '
    + 'betting and lottery shops and more), vacant units and online pick-up points (BBOX)',
  station_clearance: 'GTFS: the share of the border (the box, or the circle when it is one) that '
    + `lies at least ${num(VOL1_STATION_CLEARANCE_M)} m from every stop this map serves in play, `
    + `${num(VOL1_STATION_CLEARANCE_M)} m being the shorter of the card's two printings; on a `
    + 'grid, none only when every cell lies wholly near one stop, so that zero is exact, and the '
    + "share from each cell's centre, an estimate",
  water_or_coast: 'OSM: natural=water, landuse=reservoir|basin and waterway=river|canal, pools '
    + 'excluded, named or not, plus natural=coastline and derived great-lake shore (BBOX)',
});

// Curses whose map-specific judgement is an INTERPRETATIONS row.
const S3_CURSE_INTERP = Object.freeze({
  egg_partner: 'spending_curses_grouped',
  impressionable_consumer: 'spending_curses_grouped',
  lemon_phylactery: 'spending_curses_grouped',
  urban_explorer: 'urban_explorer_cost',
  spotty_memory: 'spotty_memory_small_game',
});

/**
 * Decide keep / warn / remove / player-choice for all 24 curses.
 *
 * Tier 1 (4 curses) the rulebook itself removes; tier 2 (5) is map-contingent and
 * auto-removed; tier 3 (10) warns only; tier 4 (5) is not map-contingent. Two
 * predicates are not OSM: Unguided Tourist reads `LOW_STREETVIEW_COUNTRIES`,
 * U-Turn reads `gtfsFacts.u_turn`. `metrics` (optional) supplies
 * `assumedSchedule`, which only U-Turn's wait-based verdict depends on.
 *
 * @param {Object} size @param {Object} geo @param {Object} gtfsFacts
 * @param {string|null} countryCode
 * @param {Object|null} [metrics] the `networkMetrics()` table, for `assumedSchedule`
 * @returns {Array<Object>} CurseAudit rows
 */
export function auditCurses(size, geo, gtfsFacts, countryCode, metrics = null) {
  const counts = geo.available ? geo.curseCounts : {};
  const cuisines = geo.available ? geo.cuisines : {};
  const stats = geo.available && geo.cuisineStats ? geo.cuisineStats : null;
  const uTurn = gtfsFacts.u_turn || {};
  const windowH = size.name === 'large' ? 1.0 : 0.5;
  const out = [];

  for (const c of CURSES) {
    let count = counts[c.id] === undefined ? null : counts[c.id];
    const pk = c.predicateKey || '';
    let predicate = Object.prototype.hasOwnProperty.call(S3_CURSE_PREDICATE_WORDS, pk)
      ? S3_CURSE_PREDICATE_WORDS[pk] : 'not map-contingent';
    let action = 'keep';
    let lead = '';
    let detail = c.removalRule;
    const facts = c.test ? [fact(c.test, 'filter')] : [];
    /** @type {string|null} */ let degrade = null;

    if (c.id === 'unguided_tourist') {
      predicate = `Street View coverage table, country ${String(countryCode || 'unknown').toUpperCase()}`;
      count = null;
      if (countryCode === null || countryCode === undefined) {
        action = 'warn';
        degrade = geo.available ? 'country_unresolved' : 'osm_unavailable';
        lead = 'check Street View coverage yourself before you shuffle';
        detail = `${c.removalRule} The map's country could not be resolved, so Street View `
          + 'coverage is unknown; the rulebook removes this curse wherever coverage is poor.';
      } else if (LOW_STREETVIEW_COUNTRIES.includes(countryCode)) {
        action = 'remove';
        facts.push(fact(String(countryCode).toUpperCase(), 'globe'),
          fact('Street View · low', 'street-view', 'danger'));
        detail = `${c.removalRule} ${String(countryCode).toUpperCase()} is on the low-coverage list.`;
      } else {
        facts.push(fact(String(countryCode).toUpperCase(), 'globe'),
          fact('Street View · broad', 'street-view', 'success'));
        detail = `${c.removalRule} ${String(countryCode).toUpperCase()} has broad coverage.`;
      }
    } else if (c.id === 'u_turn') {
      const share = Number(uTurn.multi_route_stop_share || 0.0);
      const wait = uTurn.median_wait_other_route_min === undefined
        ? null : uTurn.median_wait_other_route_min;
      const windowMin = windowH * 60;
      count = null;
      facts.push(fact(`${pct(share)} of stops have a 2nd route`, 'shuffle', 'neutral', fillPct(share)));
      if (metrics && metrics.assumedSchedule) {
        // The wait comes from a synthesized timetable, so neither branch below
        // is a measurement; the route-share half is real geometry and still quoted.
        action = 'player-choice';
        degrade = 'assumed_schedule';
        lead = 'check the real timetable before you count on it';
        detail = `${c.removalRule} ${pct(share)} of stops carry a second route, which is real `
          + 'mapped geometry, but the wait for a different route comes from an assumed timetable, '
          + `so whether the hatch opens inside the ${num(windowMin)}-minute window is not measured.`;
      } else {
        if (wait !== null) {
          facts.push(fact(`median wait ${mins(wait)} · window ${mins(windowMin)}`, 'clock'));
        }
        if (share < 0.20 || (wait !== null && wait > windowMin)) {
          action = 'warn';
          facts.push(fact('Likely to fizzle', 'circle-minus', 'warning'));
          detail = `${c.removalRule} Here only ${pct(share)} of stops carry a second route`
            + (wait !== null
              ? ` and the median wait for one is ${mins(wait)} against the card's `
                + `${num(windowMin)}-minute window`
              : '')
            + ', so the escape hatch opens more often than the curse bites.';
        } else {
          detail = `${c.removalRule} Here ${pct(share)} of stops carry a second route`
            + (wait !== null
              ? ` and the median wait for one is ${mins(wait)} against the card's `
                + `${num(windowMin)}-minute window`
              : '')
            + ', so it usually bites.';
        }
      }
    } else if (c.id === 'egg_partner' || c.id === 'impressionable_consumer') {
      action = 'player-choice';
      if (count === 0) {
        action = 'remove';
        lead = 'uncastable here anyway';
        detail = `${c.removalRule} The map has none of the shops this curse needs.`;
      }
    } else if (c.id === 'bridge_troll') {
      if (count === null) {
        action = 'warn';
        lead = 'removal test not applied';
        detail = `${c.removalRule} Bridges could not be counted on this run, so the rulebook's `
          + 'own removal test could not be applied.';
      } else if (count === 0) {
        action = 'remove';
        lead = 'no bridges on the game map';
      } else {
        lead = 'Check a seeker can stand under one.';
      }
    } else if (c.id === 'distant_cuisine') {
      const distinct = Object.keys(cuisines).length;
      if (count === null) {
        action = 'warn';
        lead = 'cuisine tags not read';
        detail = `${c.removalRule} Restaurant cuisine tags were not available on this run.`;
      } else {
        if (count === 0) {
          action = 'remove';
          lead = 'can never be cast';
        } else if (distinct <= 1) {
          action = 'warn';
          lead = 'only one country';
          facts.push(fact('only 1 country', 'utensils', 'warning'));
          detail = `${c.removalRule} ${num(count)} qualifying restaurants, but only 1 distinct `
            + 'country.';
        } else if (count < 5) {
          action = 'warn';
          lead = 'the hider has to be lucky with their zone';
          facts.push(fact(`${num(distinct)} countries`, 'utensils'),
            fact('under 5', 'utensils', 'warning'));
          detail = `${c.removalRule} Only ${num(count)} qualifying restaurants, under 5, across `
            + `${num(distinct)} countries.`;
        } else {
          facts.push(fact(`${num(distinct)} countries`, 'utensils'));
          detail = `${c.removalRule} ${num(distinct)} countries are represented.`;
        }
        if (stats && stats.total > 0) {
          const share = stats.tagged / stats.total;
          facts.push(fact(`${pct(share)} of restaurants tagged`, 'utensils', 'neutral',
            fillPct(stats.tagged, stats.total)));
          detail = `${detail} ${pct(share)} of restaurants carry a cuisine tag, so the count is a floor.`;
        } else if (count > 0) {
          detail = `${detail} Many restaurants carry no cuisine tag at all, so the count is a floor.`;
        }
      }
    } else if (c.tier === 2) {
      if (count === null) {
        action = 'warn';
        detail = `${c.removalRule} The count was not available on this run.`;
      } else if (count === 0) {
        action = 'remove';
        lead = 'none on this map';
      }
    } else if (c.tier === 3) {
      if (count !== null && count === 0) {
        action = 'warn';
        lead = 'expect this one to stall';
        detail = `${c.removalRule} Nothing on this map satisfies the predicate. It is still never `
          + 'auto-removed.';
      }
    }

    if (degrade === null && count === null && pk && pk !== 'u_turn') {
      degrade = geo.available ? 'osm_not_queried' : 'osm_unavailable';
    }

    out.push({
      id: c.id,
      name: c.name,
      tier: c.tier,
      action,
      predicate,
      count,
      why: explainText(lead, detail),
      explain: { lead, detail },
      facts,
      degrade,
      interpId: Object.prototype.hasOwnProperty.call(S3_CURSE_INTERP, c.id)
        ? S3_CURSE_INTERP[c.id] : null,
    });
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · EXPANSION PACK VOL. 1 CURSE AUDIT
// ═══════════════════════════════════════════════════════════════════════════════
//
// Called by worker.js only on a run with `opts.expansionVol1`; `auditCurses` above
// never reads anything in this block. Five kinds of row:
//
//   GATE        a casting distance against the map's reach. The only path to `remove`.
//   COUNT       an OSM count in `geo.curseCounts`, its source in `geo.curseSources`. A zero
//               warns, never removes; a layer the map files lack is listed as not measured.
//   CLEARANCE   Hide-And-Seek-Ception: the share of the border far from every stop, measured
//               by worker.js from the feed (`gtfs/network.js` stationClearance). Warns, never
//               removes.
//   UNMEASURED  a real need nothing fetched can measure. No count, always kept.
//   STATIC      not map-contingent.

/** Predicates decided without OSM: exempt from the osm_not_queried / osm_unavailable fallback. */
const S3_EXPANSION_NON_OSM_PREDICATES = Object.freeze(['distance_gate', 'station_clearance']);

/** `size.name` → index into an EXPANSION_DISTANCE_GATES triple. */
const S3_SIZE_INDEX = Object.freeze({ small: 0, medium: 1, large: 2 });

// Tier-3 rows with no data: the `predicate` string printed in the deciding-test appendix.
const S3_EXPANSION_UNMEASURED = Object.freeze({
  anonymous_benefactor: 'Not measured: needs passers-by and a unit of cash',
  queue: 'Not measured: nothing mapped says where people queue',
  quill: 'Not measured: handwritten lettering is not mapped',
  shrewd_critic: 'Not measured: star ratings are not in OpenStreetMap',
});

// Zero-count wording for the eight count rows, when the count came from the row's own
// predicate (or from no known source): [lead, sentence appended to removalRule, fact text].
const S3_EXPANSION_ZERO = Object.freeze({
  archaeologist: Object.freeze(['no historic structure mapped here',
    'OpenStreetMap marks no historic building, monument, memorial, ruin or wayside cross inside '
    + 'the border. An older building with no historic tag can still be dated, so check before you '
    + 'shuffle.', 'none mapped']),
  bargain_hunter: Object.freeze(['no shop selling goods mapped here',
    'No shop selling goods is mapped inside the border; salons, repairers, laundries and other '
    + 'services are not counted. It is still never auto-removed.', 'none mapped']),
  curious_explorer: Object.freeze(['no named museum mapped here',
    'OpenStreetMap has no named museum inside the border. Check your own map app before you '
    + 'shuffle.', 'none mapped']),
  grass_toucher: Object.freeze(['no green space mapped here',
    'No park, reserve, woodland or meadow is mapped inside the border, so such ground will be '
    + 'hard to find for either side.', 'none mapped']),
  planespotter: Object.freeze(['check for an airport just outside the map',
    'No commercial airport is mapped inside the border. Look for one near it on your map app '
    + 'before you shuffle.', 'none inside the border']),
  pomologist: Object.freeze(['no fruit seller mapped here',
    'No supermarket, greengrocer, farm shop or market is mapped inside the border, so fruit would '
    + 'have to come from somewhere this count does not see.', 'none mapped']),
  post_office: Object.freeze(['check for a post office just outside the map',
    'No post office is mapped inside the border. One just past it still pays the cost, so look on '
    + 'your map app before you shuffle.', 'none inside the border']),
  seabird: Object.freeze(['no lake, river or coast mapped here',
    'No lake, reservoir, river, canal or coastline is mapped inside the border.',
    'no water mapped']),
});

// Zero-count wording when `geo.curseSources` says the count came from the base predicate
// standing in for a Vol. 1 layer the map files lack: [fallback predicate key, lead, sentence,
// fact text]. The wording such a row had before the Vol. 1 layers existed.
const S3_EXPANSION_ZERO_FALLBACK = Object.freeze({
  bargain_hunter: Object.freeze(['shop', 'no shops mapped here',
    'No shop of any kind is mapped inside the border. It is still never auto-removed.',
    'none mapped']),
  pomologist: Object.freeze(['grocery', 'no grocery mapped here',
    'No grocery is mapped inside the border, so fruit would have to come from somewhere this '
    + 'count does not see.', 'none mapped']),
});

// The removal rule a row answered by its fallback prints in place of the catalogue's,
// where the catalogue's names the row's own layer: the words the row had before the
// Vol. 1 layers existed, so a fallback row reads as it did then, word for word.
const S3_EXPANSION_FALLBACK_RULE = Object.freeze({
  pomologist: 'The seekers have to find the same kind of fruit. Grocery stores are the signal, '
    + 'and nothing has to be bought.',
});

// Count rows with no stand-in, when `geo.curseSources` says their own world layer is absent
// from these map files (a world merged before the Vol. 1 layers): [predicate printed instead
// of the row's words, advice sentence appended to removalRule]. Kept and not measured.
const S3_EXPANSION_LAYER_ABSENT = Object.freeze({
  archaeologist: Object.freeze(['Not measured: these map files have no historic-structure layer',
    'These map files carry no historic-structure layer, so judge your own area.']),
  post_office: Object.freeze(['Not measured: these map files have no post-office layer',
    'These map files carry no post-office layer, so check your map app.']),
});

// Expansion curses whose judgement is an EXPANSION_INTERPRETATIONS row.
const S3_EXPANSION_CURSE_INTERP = Object.freeze({
  anonymous_benefactor: 'vol1_spending_curses',
  archaeologist: 'vol1_counts_warn_only',
  bargain_hunter: 'vol1_counts_warn_only',
  blind_wanderer: 'vol1_distance_gates',
  curious_explorer: 'vol1_counts_warn_only',
  express_route: 'vol1_unsettled_costs',
  five_minute_king: 'vol1_unsettled_costs',
  freewheeler: 'vol1_distance_gates',
  grass_toucher: 'vol1_counts_warn_only',
  hide_and_seek_ception: 'vol1_station_clearance',
  landline: 'vol1_distance_gates',
  mind_meld: 'vol1_two_seekers_reading',
  passenger_princess: 'vol1_two_seekers_reading',
  plagued_word: 'vol1_distance_gates',
  planespotter: 'vol1_counts_warn_only',
  pomologist: 'vol1_counts_warn_only',
  post_office: 'vol1_spending_curses',
  queue: 'vol1_tiers_are_our_call',
  quill: 'vol1_tiers_are_our_call',
  seabird: 'vol1_counts_warn_only',
  shrewd_critic: 'vol1_tiers_are_our_call',
  untethered_spirit: 'vol1_unsettled_costs',
  zipped_lip: 'vol1_two_seekers_reading',
});

/** @param {Object} o @param {string} k @returns {boolean} */
const s3Has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Import-time guards: the tables above against the catalogue (which cannot import this file).
for (const c of EXPANSION_CURSES) {
  const pk = c.predicateKey;
  if (pk !== null && !s3Has(S3_CURSE_PREDICATE_WORDS, pk)) {
    throw new Error(`Vol. 1 curse ${c.id}: predicate ${pk} has no printed words`);
  }
  const interp = S3_EXPANSION_CURSE_INTERP[c.id];
  // A two-seeker row links the two-seeker reading unless a reading of its own decides it
  // (Hide-And-Seek-Ception: the station clearance flags the row, and the two-seeker
  // reading still lists it in its affects).
  if ((interp === 'vol1_unsettled_costs') !== EXPANSION_DECK.unsettledCurseIds.includes(c.id)
    || (interp === 'vol1_two_seekers_reading' && c.minSeekers !== 2)
    || (c.minSeekers === 2 && interp !== 'vol1_two_seekers_reading'
      && interp !== 'vol1_station_clearance')
    || (interp === 'vol1_station_clearance') !== (pk === 'station_clearance')
    || (interp === 'vol1_distance_gates') !== (pk === 'distance_gate')) {
    throw new Error(`Vol. 1 curse ${c.id}: interpretation link and catalogue flags disagree`);
  }
  // Every tier-3 row with no predicate says what is not measured; nothing else does.
  if (s3Has(S3_EXPANSION_UNMEASURED, c.id) !== (c.tier === 3 && pk === null)) {
    throw new Error(`Vol. 1 curse ${c.id}: unmeasured wording and catalogue row disagree`);
  }
  // Every count row has its zero wording; nothing else does.
  const counted = pk !== null && !S3_EXPANSION_NON_OSM_PREDICATES.includes(pk);
  if (s3Has(S3_EXPANSION_ZERO, c.id) !== counted) {
    throw new Error(`Vol. 1 curse ${c.id}: zero-count wording and predicate disagree`);
  }
  if ((pk === 'distance_gate') !== s3Has(EXPANSION_DISTANCE_GATES, c.id)) {
    throw new Error(`Vol. 1 curse ${c.id}: distance gate and predicate disagree`);
  }
  // The count rows, and only they, are the ones that only warn (the spending one aside).
  if ((interp === 'vol1_counts_warn_only') !== (counted && !c.spending)) {
    throw new Error(`Vol. 1 curse ${c.id}: count-row interpretation and predicate disagree`);
  }
  const nonEmpty = (v) => typeof v === 'string' && v !== '';
  if (s3Has(S3_EXPANSION_ZERO_FALLBACK, c.id)) {
    const fb = S3_EXPANSION_ZERO_FALLBACK[c.id];
    if (!counted || !Array.isArray(fb) || fb.length !== 4 || !fb.every(nonEmpty)
      || fb[0] === pk || !s3Has(S3_CURSE_PREDICATE_WORDS, fb[0])) {
      throw new Error(`Vol. 1 curse ${c.id}: fallback zero wording is malformed`);
    }
  }
  if (s3Has(S3_EXPANSION_FALLBACK_RULE, c.id)
    && (!s3Has(S3_EXPANSION_ZERO_FALLBACK, c.id) || !nonEmpty(S3_EXPANSION_FALLBACK_RULE[c.id])
      || S3_EXPANSION_FALLBACK_RULE[c.id] === c.removalRule)) {
    throw new Error(`Vol. 1 curse ${c.id}: fallback removal rule is malformed`);
  }
  if (s3Has(S3_EXPANSION_LAYER_ABSENT, c.id)) {
    const la = S3_EXPANSION_LAYER_ABSENT[c.id];
    if (!counted || s3Has(S3_EXPANSION_ZERO_FALLBACK, c.id) || !Array.isArray(la)
      || la.length !== 2 || !la.every(nonEmpty) || !la[0].startsWith('Not measured: ')
      || /\d/.test(la[1])) {
      throw new Error(`Vol. 1 curse ${c.id}: absent-layer wording is malformed`);
    }
  }
}
for (const id of [...Object.keys(S3_EXPANSION_UNMEASURED), ...Object.keys(S3_EXPANSION_ZERO),
  ...Object.keys(S3_EXPANSION_ZERO_FALLBACK), ...Object.keys(S3_EXPANSION_FALLBACK_RULE),
  ...Object.keys(S3_EXPANSION_LAYER_ABSENT),
  ...Object.keys(S3_EXPANSION_CURSE_INTERP)]) {
  if (!EXPANSION_CURSES.some((c) => c.id === id)) {
    throw new Error(`Vol. 1 audit table names an unknown curse: ${id}`);
  }
}

/**
 * Decide keep / warn / remove for the 50 Expansion Pack Vol. 1 curses, in
 * EXPANSION_CURSES order. worker.js appends these after `auditCurses`' rows.
 *
 * Five kinds of row: GATE, COUNT, CLEARANCE, UNMEASURED and STATIC (the block
 * comment above). No row is ever `player-choice`, and the only path to `remove` is
 * a distance gate with a measured diameter AND a finite border box: the card's
 * casting distance (the shorter of its two printings) strictly over the farthest
 * apart the two sides can be, `max(diameterM + 2 × zoneRadiusM, bbox diagonal +
 * zoneRadiusM)`. An OSM zero only warns, and so does little or no ground far from
 * every stop. With `geo` unavailable the eight count rows keep and degrade
 * `osm_unavailable`; gate rows still decide from `metrics` and `geo.bbox`, and the
 * clearance row from `vol1.stationClearance`.
 *
 * A count row reads its source from `geo.curseSources` (absent: no known source).
 * Pomologist and Bargain Hunter answered by the base `grocery` / `shop` count print
 * that predicate's words and zero wording; Post Office and Archaeologist whose own
 * layer the map files lack (source null) keep, count null, no degrade, and are
 * listed as not measured.
 *
 * Each row is a CurseAudit plus four fields base rows never carry: `pack`,
 * `spending`, `unmeasured`, `unsettled`.
 *
 * @param {Object} size  reads `name` and `zoneRadiusM`
 * @param {Object} geo   reads `available`, `curseCounts`, `curseSources`, `bbox` (S, W, N, E)
 * @param {Object} gtfsFacts unused; kept so the call mirrors `auditCurses`
 * @param {string|null} countryCode unused; kept so the call mirrors `auditCurses`
 * @param {Object|null} [metrics] the `networkMetrics()` table, for `diameterM`
 * @param {{stationClearance?: Object|null}|null} [vol1] worker-computed Vol. 1 measurements:
 *   `stationClearance` is `gtfs/network.js` stationClearance's result, or null
 * @returns {Array<Object>} CurseAudit rows
 */
export function auditExpansionCurses(size, geo, gtfsFacts, countryCode, metrics = null,
  vol1 = null) {
  // A missing size or geo is "not evaluated", never a throw and never a measured zero.
  size = size || {};
  geo = geo || {};
  const counts = geo.available && geo.curseCounts ? geo.curseCounts : {};
  // Which predicate answered each count row; ignored, like the counts, with geo unavailable.
  const sources = geo.available && geo.curseSources && typeof geo.curseSources === 'object'
    ? geo.curseSources : {};
  // Numbers only: `Number(null)` is 0, and a radius of 0 would shrink the reach, which
  // is the direction that removes a curse.
  const D = metrics && typeof metrics.diameterM === 'number' ? metrics.diameterM : NaN;
  const r = typeof size.zoneRadiusM === 'number' ? size.zoneRadiusM : NaN;
  const b = Array.isArray(geo.bbox) && geo.bbox.length === 4
    && geo.bbox.every((v) => typeof v === 'number' && Number.isFinite(v)) ? geo.bbox : null;
  const diag = b ? haversineM(b[0], b[1], b[2], b[3]) : NaN;
  // Measured at the audit's own distance, or not at all. `clearShare` is the estimate the
  // threshold and the printed figure use; `openSqM === 0` is the exact "none".
  const sc = vol1 && typeof vol1 === 'object' ? vol1.stationClearance : null;
  const clearM = VOL1_STATION_CLEARANCE_M;
  const share = sc && typeof sc === 'object' && sc.clearanceM === clearM
    && typeof sc.clearShare === 'number' && Number.isFinite(sc.clearShare)
    && sc.clearShare >= 0 && sc.clearShare <= 1
    && typeof sc.openSqM === 'number' && Number.isFinite(sc.openSqM) && sc.openSqM >= 0
    ? sc.clearShare : null;
  const noneClear = share !== null && sc.openSqM === 0;
  const unsettledIds = EXPANSION_DECK.unsettledCurseIds;
  const aboveSmall = EXPANSION_DECK.unsettledAboveSmall;
  const out = [];

  for (const c of EXPANSION_CURSES) {
    const pk = c.predicateKey || '';
    const nonOsm = S3_EXPANSION_NON_OSM_PREDICATES.includes(pk);
    const counted = pk !== '' && !nonOsm;
    // A source is honoured only when it is one this row can have: its own predicate, its
    // fallback, or null where an absent layer has no stand-in. Anything else is unknown.
    const fb = s3Has(S3_EXPANSION_ZERO_FALLBACK, c.id) ? S3_EXPANSION_ZERO_FALLBACK[c.id] : null;
    const s = counted && s3Has(sources, c.id) ? sources[c.id] : undefined;
    const src = (s === pk || (fb !== null && s === fb[0])
      || (s === null && s3Has(S3_EXPANSION_LAYER_ABSENT, c.id))) ? s : undefined;
    const layerAbsent = src === null;
    const onFallback = fb !== null && src === fb[0];
    const raw = counted && !layerAbsent && s3Has(counts, c.id) ? counts[c.id] : null;
    // Absent is not zero, and neither is anything that is not a count.
    const count = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
    const unmeasured = s3Has(S3_EXPANSION_UNMEASURED, c.id) || layerAbsent;
    const wordsKey = onFallback ? fb[0] : pk;
    const predicate = layerAbsent ? S3_EXPANSION_LAYER_ABSENT[c.id][0]
      : s3Has(S3_CURSE_PREDICATE_WORDS, wordsKey) ? S3_CURSE_PREDICATE_WORDS[wordsKey]
        : unmeasured ? S3_EXPANSION_UNMEASURED[c.id] : 'not map-contingent';
    let action = 'keep';
    let lead = '';
    // A fallback row keeps the removal rule it had before the Vol. 1 layers existed.
    const rule = onFallback && s3Has(S3_EXPANSION_FALLBACK_RULE, c.id)
      ? S3_EXPANSION_FALLBACK_RULE[c.id] : c.removalRule;
    let detail = rule;
    const facts = c.test ? [fact(c.test, 'filter')] : [];
    /** @type {string|null} */ let degrade = null;

    if (pk === 'distance_gate') {
      const i = S3_SIZE_INDEX[size.name];
      const g = EXPANSION_DISTANCE_GATES[c.id];
      if (i === undefined || !g || !Number.isFinite(D) || D <= 0
        || !Number.isFinite(r) || r < 0 || !b || !Number.isFinite(diag)) {
        action = 'warn';
        degrade = 'not_evaluated';
        lead = 'casting distance not checked';
        detail = `${c.removalRule} The map's width was not available on this run.`;
      } else {
        // The shorter twin in metres; the reach is then printed in that twin's own unit.
        const miM = g.mi[i] * M_PER_MILE;
        const kmM = g.km[i] * M_PER_KM;
        const useMi = miM <= kmM;
        const gate = useMi ? { m: miM, text: miles(miM) } : { m: kmM, text: km(kmM, 0) };
        const fmt = useMi ? (m) => miles(m) : (m) => km(m, 1);
        const fine = useMi ? (m) => miles(m, 3) : (m) => km(m, 2);
        const reachM = Math.max(D + 2 * r, diag + r);
        const sizeWord = capWord(size.name);
        const remove = gate.m > reachM;
        let reachText = fmt(reachM);
        // A removal never prints the same number on both sides of "more than".
        if (remove && fmt(gate.m) === reachText) reachText = fine(reachM);
        if (remove) {
          action = 'remove';
          lead = 'the map is too small to cast it';
          detail = `${c.removalRule} In a ${sizeWord} game it needs ${gate.text}, the shorter of `
            + `its two printings, which is more than the ${reachText} this map allows between any `
            + 'two points.';
        } else if (gate.m >= VOL1_GATE_RARE_SHARE * reachM) {
          action = 'warn';
          lead = 'castable only from opposite ends';
          detail = `${c.removalRule} In a ${sizeWord} game it needs ${gate.text}, most of the `
            + `${reachText} this map allows between any two points, so the hider and the seekers `
            + 'must be near opposite ends.';
        } else {
          detail = `${c.removalRule} In a ${sizeWord} game it needs ${gate.text}, and this map `
            + `allows up to ${reachText} between two points.`;
        }
        facts.push(
          fact(`needs ${gate.text}`, 'ruler-horizontal',
            action === 'remove' ? 'danger' : action === 'warn' ? 'warning' : 'neutral'),
          fact(`map allows ${reachText}`, 'arrows-left-right'),
        );
      }
    } else if (pk === 'station_clearance') {
      // Feed geometry, not OSM: it decides on a dead world too, and its count stays null.
      if (share === null) {
        degrade = 'not_evaluated';
        detail = `${c.removalRule} Ground away from every stop was not measured on this run.`;
      } else {
        // Rounded DOWN to a tenth of a percent (the nudge absorbs float error such as
        // 0.049 * 1000 = 48.99…), so a kept share never prints under the threshold, and
        // capped a tenth under it when flagged, so a flagged share never prints as the
        // threshold or more. Under a tenth of a percent it is words, not a figure: the
        // share is an estimate, and "none" is kept for the exact test.
        const flagged = share < VOL1_CLEAR_GROUND_RARE_SHARE;
        const tiny = share < 0.001;
        const down = Math.floor(share * 1000 + 1e-9) / 1000;
        const shareText = pct(flagged
          ? Math.min(down, (Math.ceil(VOL1_CLEAR_GROUND_RARE_SHARE * 1000) - 1) / 1000)
          : down, 1);
        if (noneClear) {
          action = 'warn';
          lead = 'no ground far enough from every stop';
          detail = `${c.removalRule} No point inside the border lies ${num(clearM)} m or more `
            + 'from every stop this map serves, so the seekers cannot pay the cost anywhere '
            + 'inside it. It is flagged, never removed.';
          facts.push(fact('none inside the border', 'circle-minus', 'warning'));
        } else if (flagged) {
          action = 'warn';
          lead = 'little ground far enough from every stop';
          detail = `${c.removalRule} ${tiny ? 'Almost none' : `Only about ${shareText}`} of `
            + `the border lies ${num(clearM)} m or more from every stop this map serves, so the `
            + 'seekers must head for those gaps to pay the cost.';
          facts.push(fact(`${tiny ? 'almost none' : shareText} of the border clear of stops`,
            'ruler-horizontal', 'warning', fillPct(share)));
        } else {
          detail = `${c.removalRule} About ${shareText} of the border lies ${num(clearM)} m or `
            + 'more from every stop this map serves.';
          facts.push(fact(`${shareText} of the border clear of stops`, 'ruler-horizontal',
            'neutral', fillPct(share)));
        }
      }
    } else if (pk) {
      if (layerAbsent) {
        detail = `${rule} ${S3_EXPANSION_LAYER_ABSENT[c.id][1]}`;
      } else if (count === null) {
        detail = `${rule} The count was not available on this run.`;
      } else if (count === 0) {
        const z = onFallback ? fb.slice(1) : S3_EXPANSION_ZERO[c.id];
        action = 'warn';
        lead = z[0];
        detail = `${rule} ${z[1]}`;
        facts.push(fact(z[2], 'circle-minus', 'warning'));
      }
    }

    if (c.spending) facts.push(fact('costs money', 'coins'));
    // Words, not a digit: every number in a fact must appear in the row's why.
    if (c.minSeekers === 2) facts.push(fact('needs two or more seekers', 'users'));
    const unsettled = unsettledIds.includes(c.id)
      && !(aboveSmall.includes(c.id) && size.name === 'small');
    if (unsettled) facts.push(fact('cost unsettled', 'circle-question', 'warning'));

    if (degrade === null && count === null && pk && !nonOsm && !layerAbsent) {
      degrade = geo.available ? 'osm_not_queried' : 'osm_unavailable';
    }

    out.push({
      id: c.id,
      name: c.name,
      tier: c.tier,
      action,
      predicate,
      count,
      why: explainText(lead, detail),
      explain: { lead, detail },
      facts,
      degrade,
      interpId: s3Has(S3_EXPANSION_CURSE_INTERP, c.id) ? S3_EXPANSION_CURSE_INTERP[c.id] : null,
      pack: 'vol1',
      spending: c.spending,
      unmeasured,
      unsettled,
    });
  }
  return out;
}
