/**
 * tools/osm-world/test-pipeline.mjs — run `collectGeodata` for real, end to end.
 *
 *   uv run tools/osm-world/make-test-world.py /tmp/world
 *   node tools/osm-world/test-pipeline.mjs /tmp/world
 *
 * Nothing else executes `collectGeodata` end to end: smoke.mjs takes its failure
 * path, and `worker.js` swallows any throw into `emptyGeoData`, so a crash in the OSM
 * layer is otherwise invisible. The world is served over real HTTP with Range support
 * because `collectGeodata` builds its own readers and never takes a `fetchImpl`.
 *
 * The server binds 0.0.0.0, not loopback.
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import process from 'node:process';

import {
  collectGeodata, GEO_CATEGORIES, CURSE_PREDICATE_SELECTORS, EXPANSION_CURSE_PREDICATE_MAP,
  EXPANSION_CURSE_WORLD_LAYERS, EXPANSION_CURSE_LAYER_SELECTORS,
} from '../../osm/geodata.js';
import { openWorld, worldStatsLine, worldCount } from '../../osm/worldfile.js';
import { FlatGeobufReader } from '../../osm/flatgeobuf.js';
import { Projection } from '../../lib/geo.js';

const worldDir = process.argv[2];
if (!worldDir) {
  console.error('usage: node tools/osm-world/test-pipeline.mjs <world-dir>');
  process.exit(2);
}

// A static server that speaks Range, the way R2 does.

let rangeRequests = 0;
let bytesServed = 0;

// A path-less manifest entry ({"features": 0}) must never become a reader; its URL
// would be '<base>/undefined'. Counted so the failure is a named assertion.
let undefinedRequests = 0;

// Layers listed here 404, simulating a degraded origin. Mutated between runs.
const suppressed = new Set();

// basename → body, served instead of the file on disk (e.g. a legacy manifest).
const overrides = new Map();

const server = createServer(async (req, res) => {
  try {
    const name = basename(decodeURIComponent(req.url.split('?')[0]));
    if (name === 'undefined') undefinedRequests += 1;
    if (suppressed.has(name)) { res.writeHead(404); res.end('suppressed'); return; }
    const override = overrides.get(name);
    const body = override !== undefined ? override : await readFile(join(worldDir, name));
    const info = { size: body.length };
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]) + 1, info.size);
      const slice = body.subarray(start, end);
      rangeRequests += 1;
      bytesServed += slice.length;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end - 1}/${info.size}`,
        'Content-Length': String(slice.length),
        'Accept-Ranges': 'bytes',
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': String(info.size) });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
});

// Bind all interfaces; this box is headless.
await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

// The smallest inputs collectGeodata will accept.

const bbox = [42.9550, -85.6850, 42.9800, -85.6600];   // [s, w, n, e]
const border = { bbox };
const zones = [
  { zoneId: 'Z1', lat: 42.9700, lon: -85.6760 },   // inside Ah-Nab-Awen Park
  { zoneId: 'Z2', lat: 42.9660, lon: -85.6700 },   // near the restaurants
  { zoneId: 'Z3', lat: 42.9740, lon: -85.6690 },   // inside Riverside Park
];
const proj = new Projection(42.967, -85.672);
const radiusM = 400;

let passed = 0;
const failures = [];
const check = (what, ok, detail = '') => {
  if (ok) passed += 1;
  else failures.push(`${what}${detail ? ` — ${detail}` : ''}`);
};

const logLines = [];
let geo;
let world;
try {
  // Same sequence as worker.js.
  world = await openWorld(baseUrl);
  geo = await collectGeodata(
    world, {}, border, zones, proj, radiusM,
    {
      onProgress: () => {},
      onLog: (level, message) => logLines.push(`${level}: ${message}`),
    },
  );
} catch (err) {
  console.error('\ncollectGeodata THREW — the pipeline is broken:\n');
  console.error(err && err.stack ? err.stack : err);
  console.error('\n--- pipeline log up to the throw ---');
  for (const l of logLines) console.error(`  ${l}`);
  server.close();
  process.exit(1);
}

// What a real run has to produce.

check('geo.available', geo.available === true, JSON.stringify(geo.notes));

// Categories
check('park features found', (geo.pois.park || []).length === 2,
  `got ${(geo.pois.park || []).length}`);
check('node inside a same-category park was deduped',
  !(geo.pois.park || []).some((p) => p.osmType === 'node'),
  (geo.pois.park || []).map((p) => `${p.osmType}/${p.osmId}`).join(','));
check('park count matches feature list', geo.counts.park === (geo.pois.park || []).length,
  `counts.park=${geo.counts.park}`);
check('restaurants found', (geo.pois.restaurant || []).length === 3,
  `got ${(geo.pois.restaurant || []).length}`);
// A feature crossing the map with no vertex inside it must survive the superset filter.
check('a feature crossing the map with no vertex inside is kept',
  (geo.pois.water || []).some((p) => p.name === 'Crossing Canal'),
  (geo.pois.water || []).map((p) => p.name).join(' | ') || '(no water)');
check('water count agrees with the feature list',
  geo.counts.water === (geo.pois.water || []).length,
  `counts.water=${geo.counts.water} vs pois=${(geo.pois.water || []).length}`);
check('rings kept for park (RING_CATEGORIES)',
  (geo.pois.park || []).every((p) => p.rings && p.rings.length > 0));
check('rings NOT kept for restaurant',
  (geo.pois.restaurant || []).every((p) => !p.rings || p.rings.length === 0));

// THE regression this file exists for.
check('zoneInventory ran and produced per-zone rows',
  geo.zoneInventory && Object.keys(geo.zoneInventory).length === 3,
  JSON.stringify(Object.keys(geo.zoneInventory || {})));
check('zonePolygonHits produced', geo.zonePolygonHits
  && Object.keys(geo.zonePolygonHits).length === 3);
check('the two zone predicates differ (icon vs polygon)',
  JSON.stringify(geo.zoneInventory) !== JSON.stringify(geo.zonePolygonHits));

// Density grid
check('density counts are exact map-wide sums',
  geo.counts.building === 120 + 98 + 140 + 87, `got ${geo.counts.building}`);
check('the out-of-bbox density cell was excluded',
  geo.counts.building < 999, `got ${geo.counts.building}`);
check('density merged into per-zone inventory',
  Object.values(geo.zoneInventory).some((row) => (row.building || 0) > 0),
  JSON.stringify(geo.zoneInventory));
check('density categories marked partial in provenance',
  geo.queries.filter((q) => q.key === 'building').every((q) => q.partial === true));

// Admin, without Nominatim
check('country code from ISO3166-1 on the level-2 polygon',
  geo.admin.countryCode === 'us', String(geo.admin.countryCode));
// The R-tree returns Canada (bbox contains the map); only a geometry test rejects it.
check('a country whose bbox contains the map but whose geometry does not is rejected',
  geo.admin.countryCode !== 'ca',
  `countryCode=${geo.admin.countryCode} — the admin bbox superset was not filtered`);
check('the bbox-only country does not fake an international border',
  geo.admin.borderLevels[0] !== true,
  JSON.stringify(geo.admin.borderLevels));
check('admin.source is the new value', geo.admin.source === 'world',
  String(geo.admin.source));
check('first ordinal anchored on the ISO3166-2 level (4)',
  geo.admin.ordinals[1] === 4, JSON.stringify(geo.admin.ordinals));
check('place name from the zone census, not the bbox centre',
  geo.admin.placeName === 'Grand Rapids', String(geo.admin.placeName));
check('per-zone admin ladder populated',
  Object.keys(geo.admin.perZone).length === 3);

// Phase 0: the double-emit fix on build.py's real pipeline. `pitch` and `coastline`
// come from an OSM XML fixture run through build.py. Way 7101 is a closed way and
// must yield exactly one record, not polygon plus zero-area linestring.
const pitchPois = geo.pois.pitch || [];
check('closed way exports exactly one record (geometry class)',
  pitchPois.filter((p) => p.osmId === 7101).length === 1,
  pitchPois.map((p) => `${p.osmType}/${p.osmId}`).join(','));
check('unclosed way carrying an area tag is dropped as a mapping error',
  !pitchPois.some((p) => p.osmId === 7102),
  pitchPois.map((p) => `${p.osmType}/${p.osmId}`).join(','));
check('pitch count is the deduplicated count', geo.counts.pitch === 2,
  `counts.pitch=${geo.counts.pitch}`);
// Mixed layer: coastline keeps `linestring` (way 7104 is open), so closed way 7103
// double-emits and the streaming dedup pass must drop its linestring copy.
const coastPois = geo.pois.coastline || [];
check('closed way on a mixed layer exports exactly one record (dedup pass)',
  coastPois.filter((p) => p.osmId === 7103).length === 1,
  coastPois.map((p) => `${p.osmType}/${p.osmId}`).join(','));
check('open linestring on a mixed layer survives the dedup',
  coastPois.filter((p) => p.osmId === 7104).length === 1,
  coastPois.map((p) => `${p.osmType}/${p.osmId}`).join(','));
check('coastline count is the deduplicated count', geo.counts.coastline === 2,
  `counts.coastline=${geo.counts.coastline}`);
check('tumble_ground curse reads the deduplicated pitch count',
  geo.curseCounts.endless_tumble === 2, `endless_tumble=${geo.curseCounts.endless_tumble}`);

// Phase 1 R5: a built layer ships only the runtime columns. Asserted on the
// FlatGeobuf header exactly, since a stray build-only column (e.g. `leisure`) is
// invisible in the POIs but costs bytes on every feature.
{
  const reader = new FlatGeobufReader(`${baseUrl}/pitch.fgb`);
  const head = await reader.open();
  const columns = head.columns.map((c) => c.name);
  check('a pipeline-built layer ships exactly the runtime columns it can',
    JSON.stringify(columns) === JSON.stringify(['osm_type', 'osm_id', 'name']),
    JSON.stringify(columns));
  // THE extra_tags SCOPING DETECTOR. make-test-world.py puts two probes on pitch way
  // w7101 as collinear vertices: node 3000000001 tagged ONLY historic=boundary_stone and
  // node 3000000002 ONLY post_office=post_depot. Scoped to their own count-only layers,
  // neither key is in pitch's export config, so osmium finds no listed tag on either
  // probe and exports neither. A GLOBAL `historic` would export node 3000000001, and a
  // global `post_office` node 3000000002, into pitch's stream; `where` drops it, but GDAL
  // has typed the columns from the whole stream by then, and an id above 2^31 - 1 widens
  // `osm_id` from FlatGeobuf INT (5) to LONG (7): a byte change in a layer that never
  // reads the key. pitch still counts 2 (the deduplicated-count check above).
  const osmId = head.columns.find((c) => c.name === 'osm_id');
  check('pitch.fgb osm_id stays FlatGeobuf INT: no scoped key leaked into its export',
    osmId !== undefined && osmId.type === 5,
    `osm_id column type ${osmId ? osmId.type : '(missing)'} (5 = INT, 7 = LONG)`);
}

// Phase 1 R1: curse layers are bbox diagonals with no properties. Envelopes must be
// bit-identical to the source features', since worldCount walks the R-tree.
{
  const rect = { minX: bbox[1], minY: bbox[0], maxX: bbox[3], maxY: bbox[2] };
  const reader = new FlatGeobufReader(`${baseUrl}/curse_cairn_terrain.fgb`);
  const diagonals = await reader.query(rect);
  check('curse layer ships exactly one diagonal per feature (id dedup)',
    diagonals.length === 2, `got ${diagonals.length}`);
  check('diagonals are 2-point linestrings with no properties',
    diagonals.every((f) => f.lines.length === 1 && f.lines[0].length === 2
      && Object.keys(f.properties).length === 0),
    JSON.stringify(diagonals.map((f) => [f.lines, f.properties])));
  const got = diagonals.map((f) => JSON.stringify(f.lines[0])).sort();
  // Compared exactly: the beach node degenerates to a zero-length diagonal.
  check('diagonal equals the source envelope exactly (closed way)',
    got.includes(JSON.stringify([[-85.675, 42.956], [-85.673, 42.958]])), got.join(' | '));
  check('a node diagonal degenerates to its own point',
    got.includes(JSON.stringify([[-85.671, 42.9565], [-85.671, 42.9565]])), got.join(' | '));
  check('cairn curse counted off the diagonals', geo.curseCounts.cairn === 2,
    `cairn=${geo.curseCounts.cairn}`);
}

// Phase 1 R2: curse_animal_habitat replaced by a partition identity.
check('curse_animal_habitat is no longer built',
  world.manifest.layers.curse_animal_habitat === undefined);
check('the R2 partition layers are built',
  world.manifest.layers.green_recreation_ground !== undefined
  && world.manifest.layers.animal_delta !== undefined,
  Object.keys(world.manifest.layers).join(','));
{
  // Envelope counts, as the client computes them. True habitat set here is six features.
  const green = await worldCount(world, 'green', bbox);
  const recreation = await worldCount(world, 'green_recreation_ground', bbox);
  const delta = await worldCount(world, 'animal_delta', bbox);
  check('partition identity holds exactly over envelopes',
    green !== null && recreation !== null && delta !== null
    && green - recreation + delta === 6,
    `${green} - ${recreation} + ${delta}`);
}
check('animal-habitat curses answered through the identity',
  geo.curseCounts.zoologist === 6 && geo.curseCounts.bird_guide === 6,
  `zoologist=${geo.curseCounts.zoologist}, bird_guide=${geo.curseCounts.bird_guide}`);
check('the substitution is logged, not silent',
  logLines.some((l) => /animal_habitat.*counted as/.test(l)),
  logLines.filter((l) => /animal_habitat/.test(l)).join(' | ') || '(no habitat log line)');

// R2's other half: a world that still ships curse_animal_habitat must be read
// directly, with no identity arithmetic. The aliased manifest points the layer at
// curse_cairn_terrain.fgb (2 features, not the identity's 6) so the two cannot be confused.
{
  const real = JSON.parse(await readFile(join(worldDir, 'manifest.json'), 'utf8'));
  overrides.set('manifest.json', Buffer.from(JSON.stringify({
    ...real,
    layers: {
      ...real.layers,
      curse_animal_habitat: { ...real.layers.curse_cairn_terrain },
    },
  })));
  const legacyLog = [];
  const legacy = await collectGeodata(
    await openWorld(baseUrl), {}, border, zones, proj, radiusM,
    { onProgress: () => {}, onLog: (level, message) => legacyLog.push(`${level}: ${message}`) },
  );
  overrides.delete('manifest.json');
  check('a manifest that still ships curse_animal_habitat is read directly',
    legacy.curseCounts.zoologist === 2 && legacy.curseCounts.bird_guide === 2,
    `zoologist=${legacy.curseCounts.zoologist}, bird_guide=${legacy.curseCounts.bird_guide}`);
  check('no partition arithmetic runs when the layer is present',
    !legacyLog.some((l) => /animal_habitat.*counted as/.test(l)),
    legacyLog.filter((l) => /animal_habitat/.test(l)).join(' | '));
  check('the rest of the run is unaffected by the legacy layer',
    legacy.available === true && (legacy.pois.park || []).length === 2);
}

// The R2 identity against merge.py's manifest degradations. Three variants differing
// only in the `green_recreation_ground` entry (the subtracted term, 1 feature here):
//   1. path-less `{"features": 0}`: a real empty layer, genuine zero: 3 − 0 + 4 = 7.
//   2. deleted from a full manifest: absent-as-zero, logged: 3 − 0 + 4 = 7.
//   3. deleted from a `"partial": true` manifest: absence means NOT BUILT; refuse.
{
  const real = JSON.parse(await readFile(join(worldDir, 'manifest.json'), 'utf8'));
  const run = async (mutate) => {
    const manifest = JSON.parse(JSON.stringify(real));
    mutate(manifest);
    overrides.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
    const lines = [];
    const out = await collectGeodata(
      await openWorld(baseUrl), {}, border, zones, proj, radiusM,
      { onProgress: () => {}, onLog: (level, message) => lines.push(`${level}: ${message}`) },
    );
    overrides.delete('manifest.json');
    return { out, lines };
  };

  // 1. path-less empty term.
  const empty = await run((m) => {
    m.layers.green_recreation_ground = { features: 0 };
  });
  check('a path-less term counts as a genuine 0 in the curse expression',
    empty.out.curseCounts.zoologist === 7 && empty.out.curseCounts.bird_guide === 7,
    `zoologist=${empty.out.curseCounts.zoologist}, bird_guide=${empty.out.curseCounts.bird_guide}`);
  check('a path-less term is not logged as absent-counted-as-0',
    !empty.lines.some((l) => /green_recreation_ground.*counted as 0/.test(l)),
    empty.lines.filter((l) => /green_recreation_ground/.test(l)).join(' | '));

  // 2. term omitted from a full manifest.
  const omitted = await run((m) => {
    delete m.layers.green_recreation_ground;
  });
  check('a term absent from a full manifest is zeroed (empty-region omission)',
    omitted.out.curseCounts.zoologist === 7,
    `zoologist=${omitted.out.curseCounts.zoologist}`);
  check('the absent-as-zero substitution is logged',
    omitted.lines.some((l) => /green_recreation_ground.*counted as 0/.test(l)),
    omitted.lines.filter((l) => /green_recreation_ground/.test(l)).join(' | ') || '(no line)');

  // 3. the same omission on a partial manifest.
  const partial = await run((m) => {
    delete m.layers.green_recreation_ground;
    m.partial = true;
  });
  check('a term absent from a partial manifest refuses instead of zeroing',
    partial.out.curseCounts.zoologist === undefined
    && partial.out.curseCounts.bird_guide === undefined,
    `zoologist=${JSON.stringify(partial.out.curseCounts.zoologist)}`);
  check('the partial-manifest refusal is a warn naming the partial build',
    partial.lines.some((l) => /^warn: .*partial/i.test(l)),
    partial.lines.filter((l) => /green_recreation_ground|partial/i.test(l)).join(' | ')
      || '(no line)');
  check('the partial-manifest run is otherwise unaffected',
    partial.out.available === true && (partial.out.pois.park || []).length === 2);
}

// Phase 1 R4: zero-valued density counts are omitted per cell.
{
  const rect = { minX: bbox[1], minY: bbox[0], maxX: bbox[3], maxY: bbox[2] };
  const reader = new FlatGeobufReader(`${baseUrl}/density.fgb`);
  const cells = await reader.query(rect);
  const zeroCell = cells.find((f) => f.points.length
    && Math.abs(f.points[0][0] - (-85.673)) < 1e-9);
  check('a zero-valued density count is ABSENT from its cell, not 0',
    zeroCell !== undefined && !('bridge' in zeroCell.properties)
    && zeroCell.properties.building === 98,
    zeroCell ? JSON.stringify(zeroCell.properties) : '(cell not found)');
  check('map-wide sums unchanged by the omission (absent reads as 0)',
    geo.counts.bridge === 1 + 2, `counts.bridge=${geo.counts.bridge}`);
}

// An empty layer (a map with no consulates) is a real state the reader must survive.
check('an empty layer reads as zero features, not an error',
  geo.counts.foreign_consulate === 0
  && (geo.pois.foreign_consulate || []).length === 0,
  `counts.foreign_consulate=${geo.counts.foreign_consulate}`);

// merge.py's other empty-layer shape: a path-less {"features": 0} entry (`mountain`
// here). It must answer 0 / [], not degrade the category, and never become a reader.
check('a path-less manifest entry answers count 0, not unavailable',
  geo.counts.mountain === 0, `counts.mountain=${JSON.stringify(geo.counts.mountain)}`);
check('a path-less manifest entry answers an empty POI list',
  Array.isArray(geo.pois.mountain) && geo.pois.mountain.length === 0,
  JSON.stringify(geo.pois.mountain));
check('a path-less entry is a genuine zero, not a degraded category',
  geo.queries.some((q) => q.key === 'mountain' && q.partial === false),
  JSON.stringify(geo.queries.find((q) => q.key === 'mountain')));
check('no "no world-file layer" warn for the path-less entry',
  !logLines.some((l) => /category mountain/.test(l)),
  logLines.filter((l) => /mountain/.test(l)).join(' | '));
check('worldCount answers 0 directly for a path-less entry',
  (await worldCount(world, 'mountain', bbox)) === 0);
check('the path-less entry gets an empty-layer provenance line, not undefined/NaN',
  geo.queries.some((q) => q.key === 'mountain' && /empty layer/.test(String(q.endpoint))
    && !/undefined|NaN/.test(String(q.endpoint))),
  String((geo.queries.find((q) => q.key === 'mountain') || {}).endpoint));
check('no request was ever made to <base>/undefined',
  undefinedRequests === 0, `${undefinedRequests} requests to /undefined`);

// Curse predicates. curse_water is 'marked' water (3); the water category is 'named' (2).
check('curse water uses its OWN layer, not the water category',
  geo.curseCounts.water_weight === 3,
  `water_weight=${geo.curseCounts.water_weight}, counts.water=${geo.counts.water}`);
check('curse water differs from the named-water category count',
  geo.curseCounts.water_weight !== geo.counts.water);
check('curse from density grid', geo.curseCounts.jammed_door === geo.counts.building,
  `jammed_door=${geo.curseCounts.jammed_door}`);
check('distant cuisine counted from restaurant tags',
  geo.curseCounts.distant_cuisine === 2, `got ${geo.curseCounts.distant_cuisine}`);

// Cuisines and legal spots
check('cuisines derived', geo.cuisines && Object.keys(geo.cuisines).length === 2,
  JSON.stringify(geo.cuisines));
check('legal spots produced', geo.legalSpots && Object.keys(geo.legalSpots).length > 0);
check('every legal spot is verify-on-the-ground (path join removed)',
  Object.values(geo.legalSpots).flat().every((s) => s.verify === true));
check('private-access bench excluded from legal spots',
  !Object.values(geo.legalSpots).flat().some((s) => String(s.key || '').includes('402')),
  JSON.stringify(Object.values(geo.legalSpots).flat().map((s) => s.key)));

// Provenance
check('provenance rows carry world-file endpoints',
  geo.queries.length > 0 && geo.queries.every(
    (q) => q.cacheKey === '' && /planet snapshot|not built/.test(String(q.endpoint))),
  JSON.stringify(geo.queries.slice(0, 2)));
check('no nominatim provenance row',
  !geo.queries.some((q) => String(q.key).startsWith('nominatim')));
check('no legal-spot-path-filter row',
  !geo.queries.some((q) => q.key === 'legal-spot-path-filter'));

// It really did use Range requests
check('served over HTTP Range', rangeRequests > 0,
  `${rangeRequests} range requests, ${bytesServed} bytes`);
check('worldStatsLine reports real traffic', /range requests/.test(worldStatsLine(world)),
  worldStatsLine(world));

// Second run: the density grid is unreachable. The six grid categories must be
// ABSENT, not zero, or curses would be removed off a network error.
suppressed.add('density.fgb');
let degraded;
try {
  degraded = await collectGeodata(
    await openWorld(baseUrl), {}, border, zones, proj, radiusM,
    { onProgress: () => {}, onLog: () => {} },
  );
} catch (err) {
  failures.push(`degraded run threw: ${err && err.message}`);
}
if (degraded) {
  check('a dead density grid still yields an available OSM layer', degraded.available === true);
  for (const key of ['building', 'street', 'car_street', 'footpath', 'bridge', 'tree']) {
    check(`${key} count is ABSENT, not a fabricated 0`,
      degraded.counts[key] === undefined,
      `counts.${key} = ${JSON.stringify(degraded.counts[key])}`);
  }
  check('feature categories still resolved with the density grid down',
    (degraded.pois.park || []).length === 2);
}
suppressed.delete('density.fgb');

// Expansion Pack Vol. 1 (`opts.expansionVol1`). OFF, false or absent, must be the base
// game to the byte: the same GeoData, log and requests, and no Vol. 1 layer read. ON may
// only ADD Vol. 1 curse ids to `curseCounts`, the ON-only `curseSources` map and
// predicates to the `curse-audit` row. Its only new requests are the pack's four
// count-only layers (`EXPANSION_CURSE_WORLD_LAYERS`), read where the manifest lists them,
// so they are accounted for reader by reader. A manifest without them (every world merged
// before they joined the build table) costs no request, logs one warn line per layer,
// answers Pomologist and Bargain Hunter from the grocery and shop categories, and leaves
// Post Office and Archaeologist unanswered with a null source.
{
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const VOL1_LAYERS = EXPANSION_CURSE_WORLD_LAYERS.map(([, layer]) => layer);
  /** One collectGeodata run on a fresh world, optionally under a mutated manifest. */
  const runWith = async (opts, mutate = null) => {
    if (mutate) {
      const manifest = JSON.parse(await readFile(join(worldDir, 'manifest.json'), 'utf8'));
      mutate(manifest);
      overrides.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
    }
    try {
      const lines = [];
      const requests0 = rangeRequests;
      const bytes0 = bytesServed;
      const handle = await openWorld(baseUrl);
      const out = await collectGeodata(
        handle, opts, border, zones, proj, radiusM,
        { onProgress: () => {}, onLog: (level, message) => lines.push(`${level}: ${message}`) },
      );
      return {
        out, lines, world: handle,
        requests: rangeRequests - requests0, bytes: bytesServed - bytes0,
      };
    } finally {
      if (mutate) overrides.delete('manifest.json');
    }
  };
  const auditRow = (g) => g.queries.find((q) => q.key === 'curse-audit');
  // The `curse-audit` selector is `key: selector; key: selector`, split the way
  // render/deck.js folds it.
  const predicates = (selector) => selector.split('; ').map((p) => {
    const i = p.indexOf(': ');
    return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 2)];
  });
  const withBbox = (sel) => sel.split('{{bbox}}').join(bbox.map((v) => v.toFixed(6)).join(','));
  // GeoData minus the three places ON is allowed to differ.
  const rest = (g) => {
    const { curseCounts: _counts, curseSources: _sources, ...r } = g;
    return JSON.stringify({ ...r, queries: g.queries.filter((q) => q.key !== 'curse-audit') });
  };
  /** Requests and bytes the readers for `keys` made in one run's world. */
  const readerTotals = (handle, keys) => keys.reduce((acc, key) => {
    const reader = handle.readers.get(key);
    return reader === undefined ? acc
      : { requests: acc.requests + reader.requestCount, bytes: acc.bytes + reader.bytesFetched };
  }, { requests: 0, bytes: 0 });
  /** `on` minus `off` as multisets, in `on`'s order: the lines only one run logged. */
  const linesAdded = (on, off) => {
    const left = new Map();
    for (const l of off) left.set(l, (left.get(l) || 0) + 1);
    return on.filter((l) => {
      const n = left.get(l) || 0;
      if (n > 0) { left.set(l, n - 1); return false; }
      return true;
    });
  };

  let plain;
  let off;
  let on;
  try {
    plain = await runWith({});
    off = await runWith({ expansionVol1: false });
    on = await runWith({ expansionVol1: true });
  } catch (err) {
    failures.push(`Vol. 1: a collectGeodata run threw: ${err && err.message}`);
  }

  if (plain && off && on) {
    // OFF: identical to a run that never names the option.
    check('Vol. 1 OFF: curseCounts keys unchanged, in order',
      JSON.stringify(Object.keys(off.out.curseCounts))
        === JSON.stringify(Object.keys(plain.out.curseCounts)),
      `${Object.keys(off.out.curseCounts).join(',')} vs `
      + `${Object.keys(plain.out.curseCounts).join(',')}`);
    check('Vol. 1 OFF: curseCounts values unchanged',
      JSON.stringify(off.out.curseCounts) === JSON.stringify(plain.out.curseCounts));
    check('Vol. 1 OFF: the curse-audit row (selector and count) is unchanged',
      auditRow(off.out) !== undefined
      && JSON.stringify(auditRow(off.out)) === JSON.stringify(auditRow(plain.out)),
      JSON.stringify(auditRow(off.out)));
    // Against the base table itself, so a leak that also reaches the no-option run is caught.
    check('Vol. 1 OFF: the curse-audit selector is exactly the base predicate list',
      auditRow(off.out) !== undefined && auditRow(off.out).selector === CURSE_PREDICATE_SELECTORS
        .map(([k, sel]) => `${k}: ${withBbox(sel)}`).join('; '),
      JSON.stringify(predicates((auditRow(off.out) || { selector: '' }).selector).map(([k]) => k)));
    check('Vol. 1 OFF: the whole GeoData is byte-identical',
      JSON.stringify(off.out) === JSON.stringify(plain.out));
    check('Vol. 1 OFF: the log is identical',
      JSON.stringify(off.lines) === JSON.stringify(plain.lines),
      `${off.lines.length} vs ${plain.lines.length} lines`);
    check('Vol. 1 OFF: the request stream is identical (count and bytes)',
      off.requests === plain.requests && off.bytes === plain.bytes,
      `${off.requests}/${off.bytes} vs ${plain.requests}/${plain.bytes}`);
    check('Vol. 1 OFF: no Vol. 1 id leaks into curseCounts',
      !EXPANSION_CURSE_PREDICATE_MAP.some(([id]) => has(off.out.curseCounts, id)),
      Object.keys(off.out.curseCounts).join(','));
    check('Vol. 1 OFF: GeoData carries no curseSources key',
      !('curseSources' in off.out) && !('curseSources' in plain.out));
    check('Vol. 1 OFF: none of the four Vol. 1 layers gets a reader',
      VOL1_LAYERS.every((k) => !off.world.readers.has(k) && !plain.world.readers.has(k)),
      VOL1_LAYERS.filter((k) => off.world.readers.has(k)).join(','));

    // ON: its only new requests are the four Vol. 1 readers', reader by reader.
    const vol1Traffic = readerTotals(on.world, VOL1_LAYERS);
    check('Vol. 1 ON: each of the four Vol. 1 layers was read through its own reader',
      VOL1_LAYERS.every((k) => on.world.readers.has(k)),
      VOL1_LAYERS.filter((k) => !on.world.readers.has(k)).join(',') || '(all present)');
    check('Vol. 1 ON: every new request is a Vol. 1 reader\'s (count and bytes)',
      on.requests - off.requests === vol1Traffic.requests
      && on.bytes - off.bytes === vol1Traffic.bytes && vol1Traffic.requests > 0,
      `ON-OFF ${on.requests - off.requests}/${on.bytes - off.bytes}, Vol. 1 readers `
      + `${vol1Traffic.requests}/${vol1Traffic.bytes}`);
    check('Vol. 1 ON: no new log line',
      JSON.stringify(on.lines) === JSON.stringify(off.lines),
      on.lines.filter((l) => !off.lines.includes(l)).join(' | '));
    check('Vol. 1 ON: everything but curseCounts, curseSources and the curse-audit row equals OFF',
      rest(on.out) === rest(off.out));

    // ON: every base count kept, in the same order, with the same value.
    const offKeys = Object.keys(off.out.curseCounts);
    const onKeys = Object.keys(on.out.curseCounts);
    const vol1Ids = EXPANSION_CURSE_PREDICATE_MAP.map(([id]) => id);
    check('Vol. 1 ON: every base curse count is unchanged',
      offKeys.every((k) => on.out.curseCounts[k] === off.out.curseCounts[k]),
      offKeys.filter((k) => on.out.curseCounts[k] !== off.out.curseCounts[k]).join(','));
    check('Vol. 1 ON: the base keys keep their order',
      JSON.stringify(onKeys.filter((k) => !vol1Ids.includes(k))) === JSON.stringify(offKeys),
      onKeys.join(','));
    check('Vol. 1 ON: the only new keys are Vol. 1 curse ids',
      onKeys.filter((k) => !offKeys.includes(k)).every((k) => vol1Ids.includes(k)),
      onKeys.filter((k) => !offKeys.includes(k)).join(','));

    // Each Vol. 1 id against its source, restated here rather than read from the tables
    // under test. The four layer-backed rows name their layer literally and carry the
    // fixture's count (make-test-world.py): [id, layer, features over the test bbox].
    const fromLayer = [
      ['archaeologist', 'curse_historic_structure', 4],
      ['bargain_hunter', 'curse_retail_shop', 4],
      ['pomologist', 'curse_fruit_source', 3],
      ['post_office', 'curse_post_office', 2],
    ];
    // The rest from data already in hand: [id, what this world must ship, count from OFF].
    const src = off.out;
    const fromData = [
      ['curious_explorer', 'museum',
        () => (has(src.counts, 'museum') ? src.counts.museum : undefined)],
      // The base habitat predicate, which Zoologist already reads.
      ['grass_toucher', 'curse_animal_habitat or its partition layers',
        () => (has(src.curseCounts, 'zoologist') ? src.curseCounts.zoologist : undefined)],
      ['planespotter', 'commercial_airport',
        () => (has(src.counts, 'commercial_airport') ? src.counts.commercial_airport : undefined)],
      // Marked water (Water Weight's own count) plus coastline: BOTH terms or nothing.
      ['seabird', 'curse_water and coastline',
        () => (has(src.curseCounts, 'water_weight') && has(src.counts, 'coastline')
          ? src.curseCounts.water_weight + src.counts.coastline : undefined)],
    ];
    check('Vol. 1: this harness restates every EXPANSION_CURSE_PREDICATE_MAP id',
      JSON.stringify([...fromLayer, ...fromData].map(([id]) => id).sort())
        === JSON.stringify(vol1Ids.slice().sort()),
      vol1Ids.join(','));
    for (const [id, layer, n] of fromLayer) {
      const direct = await worldCount(world, layer, bbox);
      check(`Vol. 1 ON: ${id} is counted from ${layer} (${n} in the fixture)`,
        direct === n && on.out.curseCounts[id] === direct,
        `${id}=${on.out.curseCounts[id]}, worldCount(${layer})=${direct}, want ${n}`);
    }
    for (const [id, layer, want] of fromData) {
      const value = want();
      if (value === undefined) {
        console.log(`SKIP  Vol. 1 ${id}: this world ships no ${layer}; `
          + 'asserting it is absent instead');
        check(`Vol. 1 ON: ${id} is ABSENT when its layer is missing, not a fabricated 0`,
          !has(on.out.curseCounts, id), `${id}=${JSON.stringify(on.out.curseCounts[id])}`);
      } else {
        check(`Vol. 1 ON: ${id} is counted from ${layer}`,
          on.out.curseCounts[id] === value, `${id}=${on.out.curseCounts[id]}, want ${value}`);
      }
    }

    // curseSources: the four layers answered their own curses; the other four name a
    // source exactly when they were counted.
    const sources = on.out.curseSources || {};
    check('Vol. 1 ON: curseSources names the four Vol. 1 layers\' predicates',
      sources.archaeologist === 'historic_structure' && sources.bargain_hunter === 'retail_shop'
      && sources.pomologist === 'fruit_source' && sources.post_office === 'post_office',
      JSON.stringify(sources));
    check('Vol. 1 ON: the other four carry a string source exactly when counted',
      ['curious_explorer', 'grass_toucher', 'planespotter', 'seabird'].every(
        (id) => (typeof sources[id] === 'string') === has(on.out.curseCounts, id)),
      JSON.stringify(sources));
    check('Vol. 1 ON: curseSources is keyed by Vol. 1 curse ids only',
      Object.keys(sources).every((id) => vol1Ids.includes(id)), Object.keys(sources).join(','));

    // ON: the curse-audit row only grows: the three data-in-hand predicates, then one per
    // Vol. 1 layer that answered its curse, and it counts the keys.
    const offRow = auditRow(off.out) || { selector: '', count: NaN };
    const onRow = auditRow(on.out);
    const added = onRow ? predicates(onRow.selector).slice(predicates(offRow.selector).length) : [];
    check('Vol. 1 ON: the curse-audit selector extends the OFF one',
      onRow !== undefined && onRow.selector.startsWith(`${offRow.selector}; `),
      onRow ? onRow.selector.slice(0, 120) : '(no row)');
    check('Vol. 1 ON: the curse-audit row adds the three data-in-hand predicates, then the '
      + 'four Vol. 1 layers',
      JSON.stringify(added.map(([k]) => k))
        === JSON.stringify(['commercial_airport', 'museum', 'water_or_coast', 'fruit_source',
          'historic_structure', 'post_office', 'retail_shop']),
      JSON.stringify(added.map(([k]) => k)));
    const catSel = (key) => withBbox(GEO_CATEGORIES.find((c) => c.key === key).selector);
    const addedSel = Object.fromEntries(added);
    const offWater = predicates(offRow.selector).find(([k]) => k === 'water');
    check('Vol. 1 ON: the added category predicates print the categories\' own selectors',
      addedSel.commercial_airport === catSel('commercial_airport')
      && addedSel.museum === catSel('museum'),
      JSON.stringify(addedSel));
    check('Vol. 1 ON: water_or_coast is the water curse predicate plus the coastline selector',
      offWater !== undefined
      && addedSel.water_or_coast === `${offWater[1]}${catSel('coastline')}`,
      String(addedSel.water_or_coast));
    check('Vol. 1 ON: the four layer predicates print EXPANSION_CURSE_LAYER_SELECTORS',
      EXPANSION_CURSE_LAYER_SELECTORS.every(([k, sel]) => addedSel[k] === withBbox(sel)),
      JSON.stringify(EXPANSION_CURSE_LAYER_SELECTORS.map(([k]) => [k, addedSel[k]])));
    check('Vol. 1 ON: the curse-audit count is the ON key count',
      onRow !== undefined && onRow.count === onKeys.length
      && onRow.count === offRow.count + onKeys.filter((k) => vol1Ids.includes(k)).length,
      `count=${onRow && onRow.count}, keys=${onKeys.length}, off=${offRow.count}`);
    check('Vol. 1 ON: the rest of the curse-audit row is OFF\'s',
      onRow !== undefined
      && JSON.stringify({ ...onRow, selector: null, count: null, partial: null })
        === JSON.stringify({ ...offRow, selector: null, count: null, partial: null }));

    // BEFORE THE REBUILD: the same world with the four Vol. 1 layers taken out of the
    // manifest, which is every world merged before they joined the build table.
    const strip = (m) => { for (const key of VOL1_LAYERS) delete m.layers[key]; };
    let preOff;
    let preOn;
    try {
      preOff = await runWith({ expansionVol1: false }, strip);
      preOn = await runWith({ expansionVol1: true }, strip);
    } catch (err) {
      failures.push(`Vol. 1: a pre-rebuild run threw: ${err && err.message}`);
    }
    if (preOff && preOn) {
      check('Vol. 1 pre-rebuild OFF: GeoData equals OFF on the full world',
        JSON.stringify(preOff.out) === JSON.stringify(off.out));
      check('Vol. 1 pre-rebuild OFF: the log equals OFF on the full world',
        JSON.stringify(preOff.lines) === JSON.stringify(off.lines),
        linesAdded(preOff.lines, off.lines).join(' | '));
      check('Vol. 1 pre-rebuild OFF: requests and bytes equal OFF on the full world',
        preOff.requests === off.requests && preOff.bytes === off.bytes,
        `${preOff.requests}/${preOff.bytes} vs ${off.requests}/${off.bytes}`);
      check('Vol. 1 pre-rebuild ON: zero new requests (count and bytes)',
        preOn.requests === preOff.requests && preOn.bytes === preOff.bytes
        && VOL1_LAYERS.every((k) => !preOn.world.readers.has(k)),
        `${preOn.requests}/${preOn.bytes} vs ${preOff.requests}/${preOff.bytes}`);
      const newLines = linesAdded(preOn.lines, preOff.lines);
      check('Vol. 1 pre-rebuild ON: exactly one warn line per missing layer, in table order',
        JSON.stringify(newLines) === JSON.stringify([
          'warn: curse predicate fruit_source: no curse_fruit_source layer in the manifest',
          'warn: curse predicate historic_structure: no curse_historic_structure layer in the manifest',
          'warn: curse predicate post_office: no curse_post_office layer in the manifest',
          'warn: curse predicate retail_shop: no curse_retail_shop layer in the manifest',
        ]),
        newLines.join(' | ') || '(no new line)');
      const cc = preOn.out.curseCounts;
      const ss = preOn.out.curseSources || {};
      check('Vol. 1 pre-rebuild ON: Post Office and Archaeologist unanswered, source null',
        !has(cc, 'post_office') && !has(cc, 'archaeologist')
        && ss.post_office === null && ss.archaeologist === null,
        `post_office=${JSON.stringify(cc.post_office)}/${JSON.stringify(ss.post_office)}, `
        + `archaeologist=${JSON.stringify(cc.archaeologist)}/${JSON.stringify(ss.archaeologist)}`);
      check('Vol. 1 pre-rebuild ON: Pomologist falls back to the grocery category (4)',
        cc.pomologist === preOn.out.counts.grocery && cc.pomologist === 4
        && ss.pomologist === 'grocery',
        `pomologist=${cc.pomologist}, counts.grocery=${preOn.out.counts.grocery}, `
        + `source=${JSON.stringify(ss.pomologist)}`);
      check('Vol. 1 pre-rebuild ON: Bargain Hunter falls back to the shop category (6)',
        cc.bargain_hunter === preOn.out.counts.shop && cc.bargain_hunter === 6
        && ss.bargain_hunter === 'shop',
        `bargain_hunter=${cc.bargain_hunter}, counts.shop=${preOn.out.counts.shop}, `
        + `source=${JSON.stringify(ss.bargain_hunter)}`);
      check('Vol. 1 pre-rebuild ON: every base curse count is OFF\'s',
        Object.keys(preOff.out.curseCounts).every((k) => cc[k] === preOff.out.curseCounts[k]));
      const preOffRow = auditRow(preOff.out) || { selector: '' };
      const preOnRow = auditRow(preOn.out);
      const preAdded = preOnRow
        ? predicates(preOnRow.selector).slice(predicates(preOffRow.selector).length) : [];
      check('Vol. 1 pre-rebuild ON: the curse-audit row adds exactly commercial_airport, '
        + 'museum, water_or_coast',
        preOnRow !== undefined && preOnRow.selector.startsWith(`${preOffRow.selector}; `)
        && JSON.stringify(preAdded.map(([k]) => k))
          === JSON.stringify(['commercial_airport', 'museum', 'water_or_coast']),
        JSON.stringify(preAdded.map(([k]) => k)));
      check('Vol. 1 pre-rebuild ON: the curse-audit count is the ON key count',
        preOnRow !== undefined && preOnRow.count === Object.keys(cc).length,
        `count=${preOnRow && preOnRow.count}, keys=${Object.keys(cc).length}`);
    }

    // merge.py's empty-layer shape on a Vol. 1 layer: a genuine zero, never a reader.
    let pathless;
    try {
      pathless = await runWith({ expansionVol1: true },
        (m) => { m.layers.curse_post_office = { features: 0 }; });
    } catch (err) {
      failures.push(`Vol. 1: the path-less run threw: ${err && err.message}`);
    }
    if (pathless) {
      check('Vol. 1 ON: a path-less curse_post_office is a genuine 0 from its own layer',
        pathless.out.curseCounts.post_office === 0
        && (pathless.out.curseSources || {}).post_office === 'post_office',
        `post_office=${JSON.stringify(pathless.out.curseCounts.post_office)}, source=`
        + `${JSON.stringify((pathless.out.curseSources || {}).post_office)}`);
      check('Vol. 1 ON: a path-less Vol. 1 layer never gets a reader',
        !pathless.world.readers.has('curse_post_office') && undefinedRequests === 0,
        `${undefinedRequests} requests to /undefined`);
    }

    // A partial manifest without the layer: absent means not built, so not answered.
    let partial;
    try {
      partial = await runWith({ expansionVol1: true }, (m) => {
        delete m.layers.curse_post_office;
        m.partial = true;
      });
    } catch (err) {
      failures.push(`Vol. 1: the partial-manifest run threw: ${err && err.message}`);
    }
    if (partial) {
      check('Vol. 1 ON: curse_post_office absent from a partial manifest: unanswered, source null',
        !has(partial.out.curseCounts, 'post_office')
        && (partial.out.curseSources || {}).post_office === null,
        `post_office=${JSON.stringify(partial.out.curseCounts.post_office)}, source=`
        + `${JSON.stringify((partial.out.curseSources || {}).post_office)}`);
    }

    // A dead Vol. 1 layer (listed, but its file 404s): Bargain Hunter falls back to the
    // shop category, one warn names the layer, and nothing else moves.
    suppressed.add('curse_retail_shop.fgb');
    let deadRetail;
    try {
      deadRetail = await runWith({ expansionVol1: true });
    } catch (err) {
      failures.push(`Vol. 1: the dead-retail run threw: ${err && err.message}`);
    }
    suppressed.delete('curse_retail_shop.fgb');
    if (deadRetail) {
      const dc = deadRetail.out.curseCounts;
      check('Vol. 1 ON: a dead curse_retail_shop falls back to the shop category (6)',
        dc.bargain_hunter === 6 && dc.bargain_hunter === deadRetail.out.counts.shop
        && (deadRetail.out.curseSources || {}).bargain_hunter === 'shop',
        `bargain_hunter=${dc.bargain_hunter}, source=`
        + `${JSON.stringify((deadRetail.out.curseSources || {}).bargain_hunter)}`);
      const named = deadRetail.lines.filter((l) => /^warn: /.test(l) && l.includes('curse_retail_shop'));
      check('Vol. 1 ON: the dead layer is one warn line naming it',
        named.length === 1, named.join(' | ') || '(no line)');
      check('Vol. 1 ON: the other Vol. 1 counts and every base count survive the dead layer',
        JSON.stringify(Object.keys(dc)) === JSON.stringify(onKeys)
        && onKeys.filter((k) => k !== 'bargain_hunter').every((k) => dc[k] === on.out.curseCounts[k]),
        JSON.stringify(dc));
    }

    // The two-term rule on a real degraded read: a dead coastline layer must leave
    // Seabird absent, never answered from water alone.
    if (has(on.out.curseCounts, 'seabird')) {
      suppressed.add('coastline.fgb');
      let noCoast;
      try {
        noCoast = await runWith({ expansionVol1: true });
      } catch (err) {
        failures.push(`Vol. 1: the dead-coastline run threw: ${err && err.message}`);
      }
      suppressed.delete('coastline.fgb');
      if (noCoast) {
        check('Vol. 1 ON: a dead coastline layer leaves seabird absent, not water alone',
          !has(noCoast.out.counts, 'coastline') && !has(noCoast.out.curseCounts, 'seabird'),
          `counts.coastline=${JSON.stringify(noCoast.out.counts.coastline)}, `
          + `seabird=${JSON.stringify(noCoast.out.curseCounts.seabird)}`);
        check('Vol. 1 ON: the other Vol. 1 counts survive the dead coastline layer',
          vol1Ids.filter((id) => id !== 'seabird').every(
            (id) => noCoast.out.curseCounts[id] === on.out.curseCounts[id]),
          JSON.stringify(noCoast.out.curseCounts));
      }
    } else {
      console.log('SKIP  Vol. 1 dead-coastline run: this world never answers seabird');
    }
  }
}

// Across every run above, nothing may have asked for '<base>/undefined'.
check('no run ever requested <base>/undefined',
  undefinedRequests === 0, `${undefinedRequests} requests to /undefined`);

server.close();

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  FAIL  ${f}`);
  console.log('\n--- pipeline log ---');
  for (const l of logLines) console.log(`  ${l}`);
  process.exit(1);
}
console.log(`(${rangeRequests} range requests, ${bytesServed} bytes served)`);
