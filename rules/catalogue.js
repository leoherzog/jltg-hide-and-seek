// ═══════════════════════════════════════════════════════════════════════════════
// S3 · THE CATALOGUE — the rulebook as data
// ═══════════════════════════════════════════════════════════════════════════════
//
// Transcribed from specs/rules.json (itself read off GUIDE.md / HIDING.md /
// SEEKING.md and the 24 curse card faces). Question text is verbatim. Ids follow
// contract.md §5.1/§5.2 (`radar.5mi`, `matching.admin_1`, `tentacle.metro_line`).
//
// This is data: the literal must be complete (80 questions, 24 curses, 3 sizes)
// and its counts are asserted at import time.

/**
 * One of the rulebook's 80 questions.
 * @param {string} id                'matching.park'
 * @param {'matching'|'measuring'|'radar'|'thermometer'|'photo'|'tentacle'} category
 * @param {string} label              'Park'
 * @param {string} text               the full question sentence
 * @param {string[]} sizes            which game sizes include it
 * @param {number} draw
 * @param {number} keep               == the cards the hider gains; 2 only for tentacles
 * @param {string|null} geodataRef    key into GEO_CATEGORIES, or null for GTFS-only
 * @param {{param?: number}} [extra]  param: radar/thermometer/tentacle distance, in miles
 * @returns {import('../lib/core.js').QuestionDef|Object}
 */
function Q(id, category, label, text, sizes, draw, keep, geodataRef, extra = {}) {
  return Object.freeze({
    id,
    category,
    label,
    text,
    sizes: Object.freeze(sizes),
    draw,
    keep,
    geodataRef,
    param: extra.param === undefined ? null : extra.param,
  });
}

/**
 * One of the 24 curses, with the predicate that decides whether it stays in.
 * The card face is not modeled here; this pipeline never reads it.
 * @param {string} id
 * @param {string} name
 * @param {1|2|3|4} tier              1 rulebook-explicit … 4 not map-contingent
 * @param {string|null} predicateKey  curse-predicate key, or null
 * @param {string} removalRule        plain words, printed folded under the row
 * @param {string} [test]             at most 8 words, tier 1–2; '' otherwise
 */
function C(id, name, tier, predicateKey, removalRule, test = '') {
  return Object.freeze({
    id,
    name,
    tier,
    predicateKey,
    removalRule,
    test,
  });
}

/** Share of the map diameter above which a thermometer leg is degenerate. */
export const THERMO_DEGENERATE_SHARE = 0.7;

/**
 * Catalogue size per game size, kept here for the shape assertions below. The
 * rest of the size table lives in `S1_SIZE_PARAMS` (gtfs/network.js).
 */
const SIZES = Object.freeze({
  small: Object.freeze({ catalogueSize: 58 }),
  medium: Object.freeze({ catalogueSize: 71 }),
  large: Object.freeze({ catalogueSize: 80 }),
});

export const QUESTIONS = Object.freeze([
  Q('matching.commercial_airport', 'matching', 'Commercial Airport',
    'Is your nearest commercial airport the same as my nearest commercial airport?',
    ['small', 'medium', 'large'], 3, 1, 'commercial_airport'),
  Q('matching.transit_line', 'matching', 'Transit Line',
    'Is your nearest transit line the same as my nearest transit line?',
    ['small', 'medium', 'large'], 3, 1, null),
  Q('matching.station_name_length', 'matching', "Station's Name Length",
    "Is your nearest station's name length the same as my nearest station's name length?",
    ['small', 'medium', 'large'], 3, 1, null),
  Q('matching.street_or_path', 'matching', 'Street or Path',
    'Is your nearest street or path the same as my nearest street or path?',
    ['small', 'medium', 'large'], 3, 1, 'street'),
  Q('matching.admin_1', 'matching', '1st Administrative Division',
    'Is your nearest 1st administrative division the same as my nearest 1st administrative division?',
    ['small', 'medium', 'large'], 3, 1, null),
  Q('matching.admin_2', 'matching', '2nd Administrative Division',
    'Is your nearest 2nd administrative division the same as my nearest 2nd administrative division?',
    ['small', 'medium', 'large'], 3, 1, null),
  Q('matching.admin_3', 'matching', '3rd Administrative Division',
    'Is your nearest 3rd administrative division the same as my nearest 3rd administrative division?',
    ['small', 'medium', 'large'], 3, 1, null),
  Q('matching.admin_4', 'matching', '4th Administrative Division',
    'Is your nearest 4th administrative division the same as my nearest 4th administrative division?',
    ['small', 'medium', 'large'], 3, 1, null),
  Q('matching.mountain', 'matching', 'Mountain',
    'Is your nearest mountain the same as my nearest mountain?',
    ['small', 'medium', 'large'], 3, 1, 'mountain'),
  Q('matching.landmass', 'matching', 'Landmass',
    'Is your nearest landmass the same as my nearest landmass?',
    ['small', 'medium', 'large'], 3, 1, 'coastline'),
  Q('matching.park', 'matching', 'Park',
    'Is your nearest park the same as my nearest park?',
    ['small', 'medium', 'large'], 3, 1, 'park'),
  Q('matching.amusement_park', 'matching', 'Amusement Park',
    'Is your nearest amusement park the same as my nearest amusement park?',
    ['small', 'medium', 'large'], 3, 1, 'amusement_park'),
  Q('matching.zoo', 'matching', 'Zoo',
    'Is your nearest zoo the same as my nearest zoo?',
    ['small', 'medium', 'large'], 3, 1, 'zoo'),
  Q('matching.aquarium', 'matching', 'Aquarium',
    'Is your nearest aquarium the same as my nearest aquarium?',
    ['small', 'medium', 'large'], 3, 1, 'aquarium'),
  Q('matching.golf_course', 'matching', 'Golf Course',
    'Is your nearest golf course the same as my nearest golf course?',
    ['small', 'medium', 'large'], 3, 1, 'golf_course'),
  Q('matching.museum', 'matching', 'Museum',
    'Is your nearest museum the same as my nearest museum?',
    ['small', 'medium', 'large'], 3, 1, 'museum'),
  Q('matching.movie_theater', 'matching', 'Movie Theater',
    'Is your nearest movie theater the same as my nearest movie theater?',
    ['small', 'medium', 'large'], 3, 1, 'movie_theater'),
  Q('matching.hospital', 'matching', 'Hospital',
    'Is your nearest hospital the same as my nearest hospital?',
    ['small', 'medium', 'large'], 3, 1, 'hospital'),
  Q('matching.library', 'matching', 'Library',
    'Is your nearest library the same as my nearest library?',
    ['small', 'medium', 'large'], 3, 1, 'library'),
  Q('matching.foreign_consulate', 'matching', 'Foreign Consulate',
    'Is your nearest foreign consulate the same as my nearest foreign consulate?',
    ['small', 'medium', 'large'], 3, 1, 'foreign_consulate'),
  Q('measuring.commercial_airport', 'measuring', 'Commercial Airport',
    'Compared to me, are you closer to or further from a commercial airport?',
    ['small', 'medium', 'large'], 3, 1, 'commercial_airport'),
  Q('measuring.high_speed_rail', 'measuring', 'High-Speed Train Line',
    'Compared to me, are you closer to or further from a high-speed train line?',
    ['small', 'medium', 'large'], 3, 1, 'high_speed_rail'),
  Q('measuring.rail_station', 'measuring', 'Rail Station',
    'Compared to me, are you closer to or further from a rail station?',
    ['small', 'medium', 'large'], 3, 1, 'rail_station'),
  Q('measuring.international_border', 'measuring', 'International Border',
    'Compared to me, are you closer to or further from an international border?',
    ['small', 'medium', 'large'], 3, 1, null),
  Q('measuring.admin_1_border', 'measuring', '1st Administrative Division Border',
    'Compared to me, are you closer to or further from a 1st administrative division border?',
    ['small', 'medium', 'large'], 3, 1, null),
  Q('measuring.admin_2_border', 'measuring', '2nd Administrative Division Border',
    'Compared to me, are you closer to or further from a 2nd administrative division border?',
    ['small', 'medium', 'large'], 3, 1, null),
  Q('measuring.sea_level', 'measuring', 'Sea Level',
    'Compared to me, are you closer to or further from sea level?',
    ['small', 'medium', 'large'], 3, 1, null),
  Q('measuring.body_of_water', 'measuring', 'Body of Water',
    'Compared to me, are you closer to or further from a body of water?',
    ['small', 'medium', 'large'], 3, 1, 'water'),
  Q('measuring.coastline', 'measuring', 'Coastline',
    'Compared to me, are you closer to or further from a coastline?',
    ['small', 'medium', 'large'], 3, 1, 'coastline'),
  Q('measuring.mountain', 'measuring', 'Mountain',
    'Compared to me, are you closer to or further from a mountain?',
    ['small', 'medium', 'large'], 3, 1, 'mountain'),
  Q('measuring.park', 'measuring', 'Park',
    'Compared to me, are you closer to or further from a park?',
    ['small', 'medium', 'large'], 3, 1, 'park'),
  Q('measuring.amusement_park', 'measuring', 'Amusement Park',
    'Compared to me, are you closer to or further from an amusement park?',
    ['small', 'medium', 'large'], 3, 1, 'amusement_park'),
  Q('measuring.zoo', 'measuring', 'Zoo',
    'Compared to me, are you closer to or further from a zoo?',
    ['small', 'medium', 'large'], 3, 1, 'zoo'),
  Q('measuring.aquarium', 'measuring', 'Aquarium',
    'Compared to me, are you closer to or further from an aquarium?',
    ['small', 'medium', 'large'], 3, 1, 'aquarium'),
  Q('measuring.golf_course', 'measuring', 'Golf Course',
    'Compared to me, are you closer to or further from a golf course?',
    ['small', 'medium', 'large'], 3, 1, 'golf_course'),
  Q('measuring.museum', 'measuring', 'Museum',
    'Compared to me, are you closer to or further from a museum?',
    ['small', 'medium', 'large'], 3, 1, 'museum'),
  Q('measuring.movie_theater', 'measuring', 'Movie Theater',
    'Compared to me, are you closer to or further from a movie theater?',
    ['small', 'medium', 'large'], 3, 1, 'movie_theater'),
  Q('measuring.hospital', 'measuring', 'Hospital',
    'Compared to me, are you closer to or further from a hospital?',
    ['small', 'medium', 'large'], 3, 1, 'hospital'),
  Q('measuring.library', 'measuring', 'Library',
    'Compared to me, are you closer to or further from a library?',
    ['small', 'medium', 'large'], 3, 1, 'library'),
  Q('measuring.foreign_consulate', 'measuring', 'Foreign Consulate',
    'Compared to me, are you closer to or further from a foreign consulate?',
    ['small', 'medium', 'large'], 3, 1, 'foreign_consulate'),
  Q('radar.quarter_mile', 'radar', '¼ Mile',
    'Are you within ¼ mile of me?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 0.25 }),
  Q('radar.half_mile', 'radar', '½ Mile',
    'Are you within ½ mile of me?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 0.5 }),
  Q('radar.1mi', 'radar', '1 Mile',
    'Are you within 1 mile of me?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 1.0 }),
  Q('radar.3mi', 'radar', '3 Miles',
    'Are you within 3 miles of me?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 3.0 }),
  Q('radar.5mi', 'radar', '5 Miles',
    'Are you within 5 miles of me?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 5.0 }),
  Q('radar.10mi', 'radar', '10 Miles',
    'Are you within 10 miles of me?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 10.0 }),
  Q('radar.25mi', 'radar', '25 Miles',
    'Are you within 25 miles of me?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 25.0 }),
  Q('radar.50mi', 'radar', '50 Miles',
    'Are you within 50 miles of me?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 50.0 }),
  Q('radar.100mi', 'radar', '100 Miles',
    'Are you within 100 miles of me?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 100.0 }),
  Q('radar.choose', 'radar', 'Choose',
    'Are you within a distance of my choosing of me?',
    ['small', 'medium', 'large'], 2, 1, null),
  Q('thermometer.half_mile', 'thermometer', '½ Mile',
    'After traveling ½ mile, am I hotter or colder?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 0.5 }),
  Q('thermometer.3mi', 'thermometer', '3 Miles',
    'After traveling 3 miles, am I hotter or colder?',
    ['small', 'medium', 'large'], 2, 1, null, { param: 3.0 }),
  Q('thermometer.10mi', 'thermometer', '10 Miles',
    'After traveling 10 miles, am I hotter or colder?',
    ['medium', 'large'], 2, 1, null, { param: 10.0 }),
  Q('thermometer.50mi', 'thermometer', '50 Miles',
    'After traveling 50 miles, am I hotter or colder?',
    ['large'], 2, 1, null, { param: 50.0 }),
  Q('photo.any_building_visible_from_transit_station', 'photo', 'Any Building Visible from Transit Station',
    'Send me a photo of any building visible from transit station.',
    ['small', 'medium', 'large'], 1, 1, null),
  Q('photo.widest_street', 'photo', 'Widest Street',
    'Send me a photo of widest street.',
    ['small', 'medium', 'large'], 1, 1, null),
  Q('photo.tree', 'photo', 'Tree',
    'Send me a photo of tree.',
    ['small', 'medium', 'large'], 1, 1, null),
  Q('photo.tallest_structure_in_your_current_sightline', 'photo', 'Tallest Structure in Your Current Sightline',
    'Send me a photo of tallest structure in your current sightline.',
    ['small', 'medium', 'large'], 1, 1, null),
  Q('photo.you', 'photo', 'You',
    'Send me a photo of you.',
    ['small', 'medium', 'large'], 1, 1, null),
  Q('photo.the_sky', 'photo', 'The Sky',
    'Send me a photo of the sky.',
    ['small', 'medium', 'large'], 1, 1, null),
  Q('photo.tallest_building_visible_from_transit_station', 'photo', 'Tallest Building Visible from Transit Station',
    'Send me a photo of tallest building visible from transit station.',
    ['medium', 'large'], 1, 1, null),
  Q('photo.trace_nearest_street_path', 'photo', 'Trace Nearest Street/Path',
    'Send me a photo of trace nearest street/path.',
    ['medium', 'large'], 1, 1, null),
  Q('photo.2_buildings', 'photo', '2 Buildings',
    'Send me a photo of 2 buildings.',
    ['medium', 'large'], 1, 1, null),
  Q('photo.restaurant_interior', 'photo', 'Restaurant Interior',
    'Send me a photo of restaurant interior.',
    ['medium', 'large'], 1, 1, null),
  Q('photo.park', 'photo', 'Park',
    'Send me a photo of park.',
    ['medium', 'large'], 1, 1, null),
  Q('photo.grocery_store_aisle', 'photo', 'Grocery Store Aisle',
    'Send me a photo of grocery store aisle.',
    ['medium', 'large'], 1, 1, null),
  Q('photo.place_of_worship', 'photo', 'Place of Worship',
    'Send me a photo of place of worship.',
    ['medium', 'large'], 1, 1, null),
  Q('photo.train_platform', 'photo', 'Train Platform',
    'Send me a photo of train platform.',
    ['medium', 'large'], 1, 1, null),
  Q('photo.half_mile_of_streets_traced', 'photo', '½ Mile of Streets Traced',
    'Send me a photo of ½ mile of streets traced.',
    ['large'], 1, 1, null),
  Q('photo.tallest_mountain_visible_from_transit_station', 'photo', 'Tallest Mountain Visible from Transit Station',
    'Send me a photo of tallest mountain visible from transit station.',
    ['large'], 1, 1, null),
  Q('photo.biggest_body_of_water', 'photo', 'The Biggest Body of Water in Your Zone',
    'Send me a photo of the biggest body of water in your zone.',
    ['large'], 1, 1, null),
  Q('photo.5_buildings', 'photo', '5 Buildings',
    'Send me a photo of 5 buildings.',
    ['large'], 1, 1, null),
  Q('tentacle.museum', 'tentacle', 'Museums Within 1 Mile',
    'Within 1 mile of me, which museums are you nearest to? (You must also be within 1 mile.)',
    ['medium', 'large'], 4, 2, 'museum', { param: 1.0 }),
  Q('tentacle.library', 'tentacle', 'Libraries Within 1 Mile',
    'Within 1 mile of me, which libraries are you nearest to? (You must also be within 1 mile.)',
    ['medium', 'large'], 4, 2, 'library', { param: 1.0 }),
  Q('tentacle.movie_theater', 'tentacle', 'Movie Theaters Within 1 Mile',
    'Within 1 mile of me, which movie theaters are you nearest to? (You must also be within 1 mile.)',
    ['medium', 'large'], 4, 2, 'movie_theater', { param: 1.0 }),
  Q('tentacle.hospital', 'tentacle', 'Hospitals Within 1 Mile',
    'Within 1 mile of me, which hospitals are you nearest to? (You must also be within 1 mile.)',
    ['medium', 'large'], 4, 2, 'hospital', { param: 1.0 }),
  Q('tentacle.metro_line', 'tentacle', 'Metro Lines Within 15 Miles',
    'Within 15 miles of me, which metro lines are you nearest to? (You must also be within 15 miles.)',
    ['large'], 4, 2, null,
    { param: 15.0 }),
  Q('tentacle.zoo', 'tentacle', 'Zoos Within 15 Miles',
    'Within 15 miles of me, which zoos are you nearest to? (You must also be within 15 miles.)',
    ['large'], 4, 2, 'zoo', { param: 15.0 }),
  Q('tentacle.aquarium', 'tentacle', 'Aquariums Within 15 Miles',
    'Within 15 miles of me, which aquariums are you nearest to? (You must also be within 15 miles.)',
    ['large'], 4, 2, 'aquarium', { param: 15.0 }),
  Q('tentacle.amusement_park', 'tentacle', 'Amusement Parks Within 15 Miles',
    'Within 15 miles of me, which amusement parks are you nearest to? (You must also be within 15 miles.)',
    ['large'], 4, 2, 'amusement_park', { param: 15.0 }),
]);

// `removalRule` and `test` are our page wording; on tier 1 they paraphrase the rulebook's
// instruction. Card text lives only on the faces (www.lifack.ch/img/cards).
export const CURSES = Object.freeze([
  // ── tier 1 · the rulebook says to remove it ───────────────────────────────
  C('bridge_troll', 'Curse of the Bridge Troll', 1, 'bridge',
    'Remove when the map contains no bridges.',
    'needs bridges'),
  C('egg_partner', 'Curse of the Egg Partner', 1, 'grocery',
    'The grocery count only says whether an egg is obtainable.',
    'needs groceries · spending'),
  C('impressionable_consumer', 'Curse of the Impressionable Consumer', 1, 'shop',
    'The shop count is the secondary check: an ad 100 ft from its subject needs ' +
    'commercial density.',
    'needs shops · spending'),
  C('unguided_tourist', 'Curse of the Unguided Tourist', 1, null,
    'The rulebook removes it where Street View coverage is poor; its own example is Germany. ' +
    'Coverage is read from a per-country table, not from the map.',
    'needs Street View'),

  // ── tier 2 · map-contingent by derivation, hard enough to auto-remove ─────
  C('distant_cuisine', 'Curse of the Distant Cuisine', 2, 'cuisine',
    'Removed when no restaurant serves a foreign cuisine. Flagged under five, or when only ' +
    'one country is represented, because then every qualifying restaurant is the same ' +
    'distance away.',
    'needs foreign restaurants'),
  C('lemon_phylactery', 'Curse of the Lemon Phylactery', 2, 'grocery',
    'Every seeker has to buy a lemon.',
    'needs groceries · spending'),
  C('luxury_car', 'Curse of the Luxury Car', 2, 'car_street',
    'Remove only when the map has no motor-vehicle street at all. Car-free transit maps ' +
    'are real: Venice, Zermatt, Mackinac Island, Hydra, Giethoorn.',
    'needs car streets'),
  C('right_turn', 'Curse of the Right Turn', 2, 'car_street',
    'The rulebook says outright that the curse has no effect where there are no streets, ' +
    'so remove it when the motor-vehicle street count is zero.',
    'needs car streets'),
  C('water_weight', 'Curse of the Water Weight', 2, 'water',
    'The casting cost is a geographic gate: with no non-pool body of water on the map the ' +
    'curse can never be cast.',
    'needs open water'),

  // ── tier 3 · map-contingent, warn only, never auto-removed ────────────────
  C('bird_guide', 'Curse of the Bird Guide', 3, 'animal_habitat',
    'Green cover is the signal for how quickly either side finds a bird worth filming.'),
  C('cairn', 'Curse of the Cairn', 3, 'cairn_terrain',
    'Loose rock is not reliably mapped, so the terrain count is a hint rather than a ' +
    'verdict; the rulebook only calls this curse useless at global scale.'),
  C('endless_tumble', 'Curse of the Endless Tumble', 3, 'tumble_ground',
    'It needs 100 ft of open, ideally sloped, publicly accessible ground; the open-ground ' +
    'count says how grim that will be here.'),
  C('jammed_door', 'Curse of the Jammed Door', 3, 'building',
    "Always satisfiable. Its bite scales with how much of the seekers' route is boardings: " +
    'punishing on a bus-heavy map, weak on a walking one.'),
  C('labyrinth', 'Curse of the Labyrinth', 3, null,
    'Needs pen and paper, which belongs in the what-to-pack list. Not a geography question.'),
  C('mediocre_travel_agent', 'Curse of the Mediocre Travel Agent', 3, 'travel_agent_stop',
    'It fails only where the seekers are somewhere with nothing around, so the signal is ' +
    'the share of stations with a public destination in range.'),
  C('ransom_note', 'Curse of the Ransom Note', 3, 'print_source',
    'Both sides need printed material found in the wild plus something to cut with, which ' +
    'is genuinely hard in a zone with no newsstand or flyer board.'),
  C('u_turn', 'Curse of the U-Turn', 3, 'u_turn',
    'The card lets the seekers off when another route serves the next station inside its ' +
    'window, so it only bites where stops share routes.'),
  C('urban_explorer', 'Curse of the Urban Explorer', 3, null,
    'It permanently kills the Transit Line matching question, which requires the seekers ' +
    'to be on moving transit.'),
  C('zoologist', 'Curse of the Zoologist', 3, 'animal_habitat',
    'The hider picks the category, so they will pick bird or bug; zoos and aquariums ' +
    'explicitly do not count.'),

  // ── tier 4 · not map-contingent at all ───────────────────────────────────
  C('drained_brain', 'Curse of the Drained Brain', 4, null,
    'It cannot break on any map, because the Choose radar keeps at least one radar ' +
    'question answerable.'),
  C('gamblers_feet', "Curse of the Gambler's Feet", 4, null, ''),
  C('hidden_hangman', 'Curse of the Hidden Hangman', 4, null, ''),
  // Its note is the only place the rulebook independently restates the base draw/keep
  // numbers, and they agree with SEEKING.md exactly.
  C('overflowing_chalice', 'Curse of the Overflowing Chalice', 4, null, ''),
  C('spotty_memory', 'Curse of the Spotty Memory', 4, null,
    'A Small game has only five question categories.'),
]);

// ── shape assertions, run at import; they have caught real transcription errors ──

/** @param {boolean} cond @param {string} msg */
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/** Counter(...).items() sorted by key, as a comparable array of [key, count]. */
function sortedCounts(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  return [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

assert(QUESTIONS.length === 80, `question catalogue is ${QUESTIONS.length}, expected 80`);
assert(new Set(QUESTIONS.map((q) => q.id)).size === 80, 'duplicate question id');
assert(CURSES.length === 24, `curse deck is ${CURSES.length}, expected 24`);
assert(new Set(CURSES.map((c) => c.id)).size === 24, 'duplicate curse id');
assert(
  JSON.stringify(sortedCounts(QUESTIONS.map((q) => q.category))) === JSON.stringify([
    ['matching', 20], ['measuring', 20], ['photo', 18], ['radar', 10],
    ['tentacle', 8], ['thermometer', 4]]),
  'category counts do not match the rulebook',
);
assert(
  JSON.stringify(sortedCounts(CURSES.map((c) => c.tier))) === JSON.stringify([
    [1, 4], [2, 5], [3, 10], [4, 5]]),
  'curse tier counts do not match rules.md §4',
);
for (const [sizeName, expected] of [['small', 58], ['medium', 71], ['large', 80]]) {
  const got = QUESTIONS.filter((q) => q.sizes.includes(sizeName)).length;
  assert(got === expected, `${sizeName} catalogue is ${got}, expected ${expected}`);
  assert(SIZES[sizeName].catalogueSize === expected,
    `${sizeName} SIZES.catalogueSize is ${SIZES[sizeName].catalogueSize}, expected ${expected}`);
}
assert(
  !QUESTIONS.some((q) => q.category === 'tentacle' && q.sizes.includes('small')),
  'SMALL games drop the tentacle category (SEEKING.md, and the Spotty Memory note)',
);

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · INTERPRETATIONS — where the rulebook is silent and this code decides
// ═══════════════════════════════════════════════════════════════════════════════
//
// Printed folded under each row's `lead` in §Provenance. A judgement call in the
// engine without a row here is a bug. `lead` is at most 6 words with no trailing period.

/**
 * @type {ReadonlyArray<{id: string, lead: string, affects: string[], text: string,
 *   byDerivation?: Object<string, string>, byDerivationLead?: Object<string, string>,
 *   groups?: Array<{label: string, basis: 'rulebook'|'feed'|'interp', ids: string[]}>,
 *   data?: Object}>}
 */
export const INTERPRETATIONS = Object.freeze([
  { id: 'in_border_rule', lead: 'Outside the border does not exist',
    affects: Object.freeze(['every count on this page']),
    text: 'The rulebook treats locations outside the map as not existing, so every instance ' +
          'count is measured inside the drawn border. The border therefore decides most of ' +
          'this audit; a question that would change status under a slightly larger border is ' +
          'flagged borderline.' },
  // The one run-dependent row: `text` and `lead` describe the inferred derivation,
  // `byDerivation` and `byDerivationLead` the reader's-own-box alternatives.
  // `buildProvenance` picks; the row stays plain data for main-thread readers.
  { id: 'map_border_derivation', lead: "Stops' box plus one zone radius",
    affects: Object.freeze(['border', 'every instance count']),
    text: 'The border is the bounding box of the in-map stops padded by one hiding-zone ' +
          'radius, so that every legal zone lies wholly inside the map. The rulebook leaves ' +
          'borders entirely to the players; this is a default, not a rule.',
    byDerivation: Object.freeze({
      option: 'The border is the box you set on the landing map, with no padding: every ' +
              'stop, zone and instance count on this page is measured inside it. The ' +
              'rulebook leaves borders entirely to the players; this one is yours.',
      // Box drawn but not applied: it kept under `IN_PLAY_MIN_SHARE` of served
      // stops, so worker.js fell back to the whole network and degraded.
      option_fallback: 'The border is the box you drew, unpadded. It kept under half the ' +
              'served stops, so it was not applied; this is yours, not a rule.',
    }),
    byDerivationLead: Object.freeze({
      option: 'Your box, unpadded',
      option_fallback: 'Your box, not applied',
    }) },
  { id: 'osm_is_not_google_maps', lead: 'OpenStreetMap stands in for map apps',
    affects: Object.freeze(['all OSM counts', 'question health', 'endgame spots', 'amenities']),
    text: 'Matching, measuring and tentacle questions are defined by what a mapping app ' +
          'categorises, with a five-Google-Reviews legitimacy test. OpenStreetMap has no ' +
          'reviews, tags things the apps do not surface and misses chains they have. Counts ' +
          'are a lower bound, with the exact selector printed beside each so a player can ' +
          'check it.' },
  { id: 'matching_quality_is_binary', lead: 'Matching scored as a yes/no split',
    affects: Object.freeze(["every matching question's quality"]),
    text: 'A matching answer is yes or no, so its quality is the balance of that split (the ' +
          'chance two random zones answer alike), not the entropy of the nearest-feature ' +
          'partition. When every zone has its own nearest instance the answer is almost ' +
          'always no and removes one zone; the binary form shows that and entropy does not.' },
  { id: 'measuring_ties_are_their_own_answer', lead: 'Equal distance answers neither',
    affects: Object.freeze(['every measuring question']),
    text: 'The rulebook offers only closer and further, so it does not say how a hider exactly ' +
          'as far from the feature as the seeker answers. That zone answers neither and agrees ' +
          'only with zones at the same distance, so survival numbers and the dossiers\' ' +
          'concrete answers describe the same game.' },
  { id: 'measuring_quality_is_narrowing', lead: 'Measuring scored by area removed',
    affects: Object.freeze(["every measuring question's quality"]),
    text: 'A measuring question always splits the map close to evenly, so a balance score ' +
          'would rate every one perfect. Its quality is how much of the map the answer removes ' +
          'on average: one minus the mean survival, renormalised so a clean halving is 1.0.' },
  { id: 'thermometer_beyond_map', lead: 'Long legs leave the map',
    affects: Object.freeze(['thermometer.3mi', 'thermometer.10mi', 'thermometer.50mi']),
    text: 'The rulebook does not say what happens when the thermometer distance exceeds the ' +
          "map. This report says a thermometer longer than the map's straight-line diameter " +
          "can't be answered here, and one longer than 0.7 of it always gets the same answer, " +
          'because beyond that the seekers cannot travel the leg without leaving the map.',
    data: Object.freeze({ degenerateShare: THERMO_DEGENERATE_SHARE }) },
  { id: 'thermometer_bearings', lead: 'Averaged over eight bearings',
    affects: Object.freeze(['every thermometer question']),
    text: "Nothing constrains which direction the seekers travel, so the thermometer's " +
          'decision boundary is averaged over eight fixed bearings from each sampled seeker ' +
          'position.' },
  { id: 'choose_radar_radius', lead: 'Choose radar at the median distance',
    affects: Object.freeze(['radar.choose']),
    text: 'The Choose radar lets the seekers name any distance, which is why the radar ' +
          'category always keeps a question that can be answered. It is modelled at the ' +
          'median distance between two zones, which splits this particular map most evenly.' },
  { id: 'transit_line_zone_set', lead: 'Same routes reach both zones',
    affects: Object.freeze(['matching.transit_line']),
    text: 'Your nearest transit line is modelled as the set of routes reaching your zone ' +
          'circle, and two zones answer yes when those sets are identical.' },
  { id: 'street_singleton_partition', lead: 'One nearest street per zone',
    affects: Object.freeze(['matching.street_or_path']),
    text: 'Street geometry is counted map-wide but not downloaded, so the nearest-street ' +
          'partition is modelled as one class per zone. That is the honest worst case for the ' +
          'seekers: the answer is almost always no, and a no removes exactly one zone.' },
  { id: 'admin_border_distance_proxy', lead: 'Border distance via neighbouring zones',
    affects: Object.freeze(['measuring.admin_1_border', 'measuring.admin_2_border']),
    text: 'Administrative boundary geometry is not downloaded. Distance to a division border ' +
          'is approximated by the distance to the nearest zone that sits in a different ' +
          'division, which is an upper bound on the true distance.' },
  { id: 'sea_level_needs_dem', lead: 'Sea Level not evaluated',
    affects: Object.freeze(['measuring.sea_level']),
    text: 'Elevation needs a digital elevation model, which this pipeline deliberately does ' +
          'not carry for one question. Sea Level is reported as not evaluated rather than ' +
          'guessed; on a map with real terrain it probably works.' },
  { id: 'coastline_definition', lead: 'Big lake shores count as coast',
    affects: Object.freeze(['measuring.coastline', 'matching.landmass']),
    text: 'OpenStreetMap marks only ocean and sea shorelines as coastline, so a great ' +
          'lake carries none. This report treats the shore of any water body larger than the ' +
          'game map as a coast and derives shore segments from it, because such a shore bounds ' +
          'the map exactly the way an ocean coast does. A shore derived this way is counted for ' +
          'the coastline question but is not treated as splitting the map into separate ' +
          "landmasses. The rulebook's one-mile-estuary clause still has no OSM equivalent." },
  { id: 'metro_line_definition', lead: 'Metro lines are rail routes',
    affects: Object.freeze(['tentacle.metro_line']),
    text: 'Metro lines are the coloured lines a map app draws, so this question is restricted ' +
          'to rail route types. On a bus-only feed it can\'t be answered. Where rail exists, a line\'s ' +
          'position is approximated by the zones its route serves.' },
  { id: 'photo_null_is_not_free', lead: 'Cannot answer still leaks a bit',
    affects: Object.freeze(['every photo question']),
    text: '“I cannot answer the question” is a real answer: it pays the hider a card and it ' +
          'still leaks one bit. Low coverage therefore counts as barely helping, never as a ' +
          'wasted draw, and the coverage share is printed.' },
  { id: 'photo_always_answerable', lead: 'Six photos scored as answerable anywhere',
    affects: Object.freeze(['photo.you', 'photo.the_sky',
      'photo.tallest_structure_in_your_current_sightline', 'photo.widest_street',
      'photo.trace_nearest_street_path', 'photo.half_mile_of_streets_traced']),
    groups: Object.freeze([
      Object.freeze({ label: 'Answerable anywhere', basis: 'rulebook',
        ids: Object.freeze(['photo.you', 'photo.the_sky',
          'photo.tallest_structure_in_your_current_sightline', 'photo.widest_street']) }),
      Object.freeze({ label: 'Assumed answerable', basis: 'interp',
        ids: Object.freeze(['photo.trace_nearest_street_path',
          'photo.half_mile_of_streets_traced']) }),
    ]),
    text: 'These are scored as answerable from any zone, so as locational questions they ' +
          'carry nothing, though the photo itself can still show the seekers a landmark or a ' +
          'skyline. Four really are answerable anywhere. The other two depend on the mapping ' +
          'app drawing the street, which is not checked here, so they are assumed answerable ' +
          'rather than reported unknown.' },
  { id: 'tentacle_double_radius', lead: 'Both tentacle reaches from the seeker',
    affects: Object.freeze(['every tentacle question']),
    text: 'The two distance blanks on a tentacle card are always the same number, and both ' +
          'reach tests are anchored on the seeker, not on the hider.' },
  { id: 'tentacle_weak_is_a_radar', lead: 'One-arm tentacle is a radar',
    affects: Object.freeze(['every tentacle question']),
    text: 'When the median zone has at most one instance in reach, the tentacle usually has at ' +
          'most one arm and its answer mostly repeats a radar at twice the card cost. Such a ' +
          'tentacle is graded weak, not functional.' },
  { id: 'seeker_positions_are_zones', lead: 'Seekers stand at stations',
    affects: Object.freeze(['every survival number']),
    text: 'Seekers stand at transit stations, so the seeker sample is drawn from the candidate ' +
          'zone set itself. Answers are computed from station icons, not from anywhere inside ' +
          "the zone circle, which is the rulebook's own measurement rule." },
  { id: 'funnel_reference_seeker', lead: 'Funnel seeker at the map centre',
    affects: Object.freeze(['How fast this map narrows']),
    text: 'The narrowing funnel is computed for a seeker standing at the zone closest to the ' +
          "map's centre of mass. A survival number averages over every seeker position; a " +
          'funnel has to pick one, and the centre is the least arbitrary choice.' },
  { id: 'reachability_one_way', guideMetrics: Object.freeze(['R1', 'S2']), lead: 'Reachability binds the hider only',
    affects: Object.freeze(['R1', 'S2']),
    text: "The rulebook's reachability constraint is one-way and applies to the hider only: " +
          'you must be able to get there inside the hiding period. Nothing requires you to be ' +
          'able to get back, so a zone that strands the seekers is reported as a tactical fact ' +
          'and never scored.' },
  { id: 'one_route_cap_is_stop_share', lead: 'One-route cap by stop share',
    affects: Object.freeze(['CAP_ONE_ROUTE']),
    text: 'The one-route cap is evaluated as the share of served stops a single route reaches, ' +
          'because per-route trip totals are not part of the metric table. A route touching ' +
          'nine stops in ten is a one-dimensional map either way.' },
  { id: 'legal_spots_are_a_shortlist', guideMetrics: Object.freeze(['E1', 'E2', 'E3']), lead: 'Endgame spots are a shortlist',
    affects: Object.freeze(['E1', 'E2', 'E3']),
    text: 'OpenStreetMap does not know whether a plaza is locked at night, so the rulebook\'s ' +
          '“publicly accessible during all game hours” test cannot be automated. Endgame spot ' +
          'counts are a shortlist for a human to check, never a verdict.' },
  // ── curse judgement calls ─────────────────────────────────────────────────
  { id: 'spending_curses_grouped', lead: 'Three spending curses, one switch',
    affects: Object.freeze(['egg_partner', 'impressionable_consumer', 'lemon_phylactery']),
    text: 'Whether to spend money is a player preference, not a measurement. The rulebook ' +
          'removes Egg Partner and Impressionable Consumer when you do not want to buy things ' +
          'during the game and is silent about Lemon Phylactery, which also makes every seeker ' +
          'buy something. That is an inconsistency, so one no-spending house rule groups all ' +
          'three.' },
  { id: 'urban_explorer_cost', lead: 'Urban Explorer can cost Transit Line',
    affects: Object.freeze(['urban_explorer', 'matching.transit_line']),
    text: 'Urban Explorer is never removed, but it permanently kills the Transit Line matching ' +
          'question. On a map where Transit Line is one of the few live matching questions, ' +
          'it costs the seekers far more than two cards.' },
  { id: 'spotty_memory_small_game', lead: 'On Small, a six rerolls',
    affects: Object.freeze(['spotty_memory']),
    text: 'A Small game has only five question categories, so a six is read as a reroll. The ' +
          'curse hurts most on a map where only two categories are any good.' },
  // ── the OSM fallback tier ─────────────────────────────────────────────────
  // Three rows for one decision: a source synthesized from OSM route relations
  // (osm/synth.js). Each constant is quoted from that module in `text` and `data`; keep both in step.
  { id: 'osm_synth_feed', guideMetrics: Object.freeze(['X3']), lead: 'Route geometry real; times assumed',
    affects: Object.freeze(['matching.transit_line', 'tentacle.metro_line',
      'photo.train_platform', 'u_turn', 'C2', 'X3']),
    text: 'Where a source is built from OpenStreetMap instead of a published feed, routes, ' +
          'stations and rail modes are read from OSM route relations and a timetable is ' +
          'synthesized. Route sets and geometry are real mapped data; every time-derived ' +
          'number is an assumption. So on such a run the metrics that would only measure ' +
          'the assumed timetable are dropped and the score renormalised — never imputed — ' +
          'the two crossing-time metrics that survive on geometry are ' +
          'relabelled as our call, and the U-Turn curse becomes a conversation rather than ' +
          'a measurement.',
    groups: Object.freeze([
      Object.freeze({ label: 'Read from OSM route relations', basis: 'feed',
        ids: Object.freeze(['matching.transit_line', 'tentacle.metro_line',
          'photo.train_platform']) }),
      Object.freeze({ label: 'Dropped · renormalised, never imputed', basis: 'interp',
        ids: Object.freeze(['C1', 'C3', 'D1', 'D2', 'D3', 'E1', 'E2', 'S3']) }),
      Object.freeze({ label: 'Relabelled as our call', basis: 'interp',
        ids: Object.freeze(['C2', 'X3']) }),
      Object.freeze({ label: 'Player choice', basis: 'interp', ids: Object.freeze(['u_turn']) }),
    ]) },
  { id: 'osm_synth_timetable', guideMetrics: Object.freeze(['S3']), lead: 'Timetable assumed from mode defaults',
    affects: Object.freeze(['C1', 'C3', 'D1', 'D2', 'D3', 'E1', 'E2', 'S3']),
    text: 'A synthesized timetable assumes service 06:00–22:00 on every day of a 14-day ' +
          'calendar; a headway from the relation\'s interval tag when it parses to a sane ' +
          '2–120 minutes, otherwise a per-mode default (subway and monorail every 6 minutes, ' +
          'light rail and tram 8, train 12, funicular 15); and travel times from distance ' +
          'along the relation\'s own line at a per-mode commercial speed (subway 32 km/h, ' +
          'light rail and tram 22, train 45, monorail 30, funicular 10) plus 30 seconds of ' +
          'dwell per stop. Every metric that is a pure function of these constants is ' +
          'dropped on such a run, because it would grade the assumption, not the city.',
    data: Object.freeze({
      serviceStartS: 6 * 3600,
      serviceEndS: 22 * 3600,
      calendarDays: 14,
      headwayMinMin: 2,
      headwayMaxMin: 120,
      dwellS: 30,
      modes: Object.freeze([
        Object.freeze({ mode: 'subway', headwayMin: 6, speedKmh: 32 }),
        Object.freeze({ mode: 'monorail', headwayMin: 6, speedKmh: 30 }),
        Object.freeze({ mode: 'light rail', headwayMin: 8, speedKmh: 22 }),
        Object.freeze({ mode: 'tram', headwayMin: 8, speedKmh: 22 }),
        Object.freeze({ mode: 'train', headwayMin: 12, speedKmh: 45 }),
        Object.freeze({ mode: 'funicular', headwayMin: 15, speedKmh: 10 }),
      ]),
    }) },
  { id: 'osm_synth_stations', lead: 'Stations are clustered OSM stop nodes',
    affects: Object.freeze(['A1', 'every stop and zone count on a synthesized source']),
    text: 'OpenStreetMap maps one stop node per line per platform, so a synthesized ' +
          'station is a cluster of those nodes: nodes sharing a normalised name merge within ' +
          '500 m, and any two nodes merge within 100 m regardless of name. Stop and zone ' +
          'counts on a synthesized source count those clusters, not the raw nodes.',
    data: Object.freeze({ clusterNameM: 500, clusterAnyM: 100 }) },
].map(Object.freeze));

/** @param {string} s @returns {number} */
const wordCount = (s) => s.split(/\s+/).filter(Boolean).length;
for (const row of INTERPRETATIONS) {
  for (const lead of [row.lead, ...Object.values(row.byDerivationLead || {})]) {
    assert(typeof lead === 'string' && lead !== '' && wordCount(lead) <= 6 && !lead.endsWith('.'),
      `interpretation ${row.id} lead must be 1–6 words with no trailing period`);
  }
}
for (const c of CURSES) {
  assert(c.tier <= 2 ? c.test !== '' && wordCount(c.test) <= 8 : c.test === '',
    `curse ${c.id} test must be 1–8 words on tier 1–2 and empty otherwise`);
}

/**
 * The question catalogue for one game size: 58 / 71 / 80 questions. SMALL drops
 * the tentacle category (the tentacle section and the Spotty Memory note both say so).
 *
 * @param {{name: string, catalogueSize: number}} size
 * @returns {Array<Object>}
 */
export function catalogueFor(size) {
  const rows = QUESTIONS.filter((q) => q.sizes.includes(size.name));
  if (rows.length !== size.catalogueSize) {
    throw new Error(`${size.name} catalogue is ${rows.length}, expected ${size.catalogueSize}`);
  }
  return rows;
}

// ═══════════════════════════════════════════════════════════════════════════════
// S3 · EXPANSION PACK VOL. 1 — the optional pack, as data
// ═══════════════════════════════════════════════════════════════════════════════
//
// Read only on a run with `opts.expansionVol1`. Nothing above this line changes
// for it: `C()`, `CURSES`, `INTERPRETATIONS` and their assertions are the base
// game, and this block has its own factory, lists and assertions.
//
// The pack touches only the hider deck: 50 curses and 30 other cards, no
// questions. No official source says "remove this curse when the map lacks X"
// for any of them, so no row here is tier 1 and every action is this page's
// call (EXPANSION_INTERPRETATIONS, `vol1_tiers_are_our_call`).
//
// No card face is stored. `removalRule` and `test` are our own wording and
// paraphrase only the one condition that decides the row.

/**
 * One of the 50 Expansion Pack Vol. 1 curses: a `C()` row plus the pack tag and
 * two flags the base deck has no need of.
 * @param {string} id
 * @param {string} name
 * @param {2|3|4} tier                same meanings as the base deck; never 1
 * @param {string|null} predicateKey  curse-predicate key, or null
 * @param {string} removalRule        plain words, printed folded under the row
 * @param {string} [test]             at most 8 words on tier 2; '' otherwise
 * @param {{spending?: boolean, minSeekers?: number}} [flags]
 */
function CX(id, name, tier, predicateKey, removalRule, test = '', flags = {}) {
  return Object.freeze({
    id,
    name,
    tier,
    predicateKey,
    removalRule,
    test,
    pack: 'vol1',
    spending: flags.spending === true,
    minSeekers: flags.minSeekers === 2 ? 2 : 1,
  });
}

// "At least this far from the hider" casting costs, [small, medium, large], both printed twins.
// The audit takes the SMALLER in metres. Long Shot is deliberately absent: its cost is a maximum.
// Source: community transcriptions, both families agree; none of the four is officially clarified.
export const EXPANSION_DISTANCE_GATES = Object.freeze({
  blind_wanderer: Object.freeze({ mi: Object.freeze([2, 6, 20]), km: Object.freeze([4, 12, 30]) }),
  freewheeler: Object.freeze({ mi: Object.freeze([2, 5, 50]), km: Object.freeze([4, 8, 80]) }),
  landline: Object.freeze({ mi: Object.freeze([2, 5, 50]), km: Object.freeze([4, 8, 80]) }),
  plagued_word: Object.freeze({ mi: Object.freeze([1, 3, 25]), km: Object.freeze([2, 6, 40]) }),
});
// Resolved gate in metres (printed as): blind_wanderer 3218.688 ('2 mi') / 9656.064 ('6 mi') /
// 30000 ('30 km'); freewheeler, landline 3218.688 ('2 mi') / 8000 ('8 km') / 80000 ('80 km');
// plagued_word 1609.344 ('1 mi') / 4828.032 ('3 mi') / 40000 ('40 km').

/** A gate at or over this share of the map's reach is flagged, never removed. Our call
 *  (interpretation vol1_distance_gates), separate from the thermometer's constant. */
export const VOL1_GATE_RARE_SHARE = 0.7;

// Hide-And-Seek-Ception's two printings of "this far from every station": 1,000 ft on the
// imperial card and 300 m on the metric one. Community transcriptions agree and the official
// product photo shows the metric card. The audit uses the shorter (VOL1_STATION_CLEARANCE_M).
export const EXPANSION_STATION_CLEARANCE = Object.freeze({ ft: 1000, m: 300 });

/** The shorter printing in metres (0.3048 is the exact international foot): 300. */
export const VOL1_STATION_CLEARANCE_M = Math.min(EXPANSION_STATION_CLEARANCE.ft * 0.3048,
  EXPANSION_STATION_CLEARANCE.m);

/** A share of the border under this lying VOL1_STATION_CLEARANCE_M from every stop is
 *  flagged, never removed. Our call (interpretation vol1_station_clearance), named like
 *  VOL1_GATE_RARE_SHARE. */
export const VOL1_CLEAR_GROUND_RARE_SHARE = 0.05;

/** Every non-null EXPANSION_CURSES predicateKey; audit.js asserts each has printed words.
 *  `grocery` and `shop` are not here: Pomologist and Bargain Hunter reach them only as the
 *  fallback when the world has no fruit-source or retail-shop layer (osm/geodata.js). */
const EXPANSION_PREDICATE_KEYS = Object.freeze(['animal_habitat', 'commercial_airport',
  'distance_gate', 'fruit_source', 'historic_structure', 'museum', 'post_office', 'retail_shop',
  'station_clearance', 'water_or_coast']);

// Order: tier 2, tier 3, tier 4, alphabetical by id inside each.
export const EXPANSION_CURSES = Object.freeze([
  // ── tier 2 · a casting distance the map's own geometry can make impossible ──
  CX('blind_wanderer', 'Curse of the Blind Wanderer', 2, 'distance_gate',
    'Castable only while the seekers are at least a set distance from the hider, so a map ' +
    'with no two points that far apart can never pay the cost.',
    'needs a wide enough map'),
  CX('freewheeler', 'Curse of the Freewheeler', 2, 'distance_gate',
    'Castable only while the seekers are far from the hider, and its Large-game distance ' +
    'needs a very large map. Removed only when no two points on the map are that far apart.',
    'needs a wide enough map'),
  CX('landline', 'Curse of the Landline', 2, 'distance_gate',
    "Shares Freewheeler's casting distance, so it leaves the deck on the same maps. Once " +
    "cast it needs wall outlets the seekers can reach, which nothing here measures.",
    'needs a wide enough map'),
  CX('plagued_word', 'Curse of the Plagued Word', 2, 'distance_gate',
    'Castable only while the seekers are at least a set distance from the hider; a map with ' +
    'no two points that far apart can never pay it.',
    'needs a wide enough map'),

  // ── tier 3 · map-dependent, warn only, never auto-removed ─────────────────
  CX('anonymous_benefactor', 'Curse of the Anonymous Benefactor', 3, null,
    'Both sides give away a unit of cash and need a passer-by to take it. Foot traffic is ' +
    'not measured here, and the money puts it on the no-spending switch.',
    '', { spending: true }),
  CX('archaeologist', 'Curse of the Archaeologist', 3, 'historic_structure',
    'Both sides need a structure whose age someone can source. Mapped historic structures ' +
    'are the signal, but most old buildings carry no historic tag, so a zero does not prove ' +
    'there is none and only flags it.'),
  CX('bargain_hunter', 'Curse of the Bargain Hunter', 3, 'retail_shop',
    'Both sides need a written discount found in person. Shops are the signal, but a zero ' +
    'does not prove no written discount exists, so it only flags it.'),
  CX('curious_explorer', 'Curse of the Curious Explorer', 3, 'museum',
    'Castable only while the seekers are near a museum that is staying open. Only named ' +
    'museums on OpenStreetMap are counted and one just past the border still pays the cost, ' +
    'so a zero only flags it. Opening hours are not checked.'),
  CX('grass_toucher', 'Curse of the Grass-Toucher', 3, 'animal_habitat',
    'Both sides need ground well away from any named street. Nothing in the map files ' +
    'measures that, so green cover stands in; the count is a hint, never a verdict.'),
  CX('hide_and_seek_ception', 'Curse of the Hide-And-Seek-Ception', 3, 'station_clearance',
    'One seeker hides from the others, so it takes at least two, and it is castable only ' +
    'while the seekers are off transit and well away from every station. How much of the ' +
    'border lies that far from every stop is the signal; water and private land count as ' +
    'open ground, so it only flags.',
    '', { minSeekers: 2 }),
  CX('planespotter', 'Curse of the Planespotter', 3, 'commercial_airport',
    'Castable only while the seekers are within reach of a commercial airport, and that ' +
    'reach is wide enough to cross the border. An airport just outside the map still counts ' +
    'for the card, so a zero only flags it.'),
  CX('pomologist', 'Curse of the Pomologist', 3, 'fruit_source',
    'The seekers have to find the same kind of fruit. Places that sell fresh fruit are the ' +
    'signal, and nothing has to be bought.'),
  CX('post_office', 'Curse of the Post Office', 3, 'post_office',
    'Castable only while the seekers are near a post office that is staying open, and the ' +
    'next question then goes by post, which costs postage. Mapped post offices are the ' +
    'signal; opening hours are not checked and one just past the border still pays the ' +
    'cost, so a zero only flags it.',
    '', { spending: true }),
  CX('queue', 'Curse of the Queue', 3, null,
    'Both sides need a real line of people to stand in. Crowds are not mapped, so judge how ' +
    'busy your area will be.'),
  CX('quill', 'Curse of the Quill', 3, null,
    'Castable only while the seekers are away from stations; they then need handwritten ' +
    'letters found in the wild. Nothing mapped says where those are.'),
  CX('seabird', 'Curse of the Seabird', 3, 'water_or_coast',
    'Castable only while the seekers are near water, natural or man-made, that the map ' +
    'shows. The count covers lakes, reservoirs, rivers, canals and coast; water just past ' +
    'the border also pays the cost, so a zero only flags it.'),
  CX('shrewd_critic', 'Curse of the Shrewd Critic', 3, null,
    'Runs on Google Maps star ratings, which this tool does not read. It bites hardest ' +
    'where well-rated places are sparse.'),

  // ── tier 4 · not map-contingent at all ───────────────────────────────────
  CX('chasm', 'Curse of the Chasm', 4, null,
    'Needs a die, which belongs in the what-to-pack list.'),
  CX('clone', 'Curse of the Clone', 4, null, ''),
  CX('data_leak', 'Curse of the Data Leak', 4, null, ''),
  CX('divine_blessing', 'Curse of the Divine Blessing', 4, null, ''),
  CX('empty_mind', 'Curse of the Empty Mind', 4, null,
    'It is played the moment it is drawn and never sits in the hand.'),
  CX('express_route', 'Curse of the Express Route', 4, null,
    "This page's sources disagree on what it costs above a Small game, so go by your own " +
    "card. Nothing here depends on the cost."),
  CX('featherless_flight', 'Curse of Featherless Flight', 4, null,
    'Needs paper, which belongs in the what-to-pack list.'),
  CX('five_minute_king', 'Curse of the 5-Minute King', 4, null,
    'Its cost names five-minute time bonuses, and what that means outside a Large game is ' +
    'not settled. Agree a reading before you shuffle.'),
  CX('gilded_inquiry', 'Curse of the Gilded Inquiry', 4, null, ''),
  CX('impenetrable_fog', 'Curse of the Impenetrable Fog', 4, null,
    'Needs a die and crossings of named streets or paths; its cost is a die roll no map ' +
    'blocks.'),
  CX('long_shot', 'Curse of the Long Shot', 4, null,
    'Its distance is a maximum, which the seekers reach as they close in, so no map rules ' +
    'it out.'),
  CX('mind_meld', 'Curse of the Mind Meld', 4, null,
    'Takes two seekers to play at all. Player count is not part of the map.',
    '', { minSeekers: 2 }),
  CX('non_dominant_hand', 'Curse of the Non-Dominant Hand', 4, null, ''),
  CX('okaihau_express', 'Curse of the Okaihau Express', 4, null, ''),
  CX('open_mind', 'Curse of the Open Mind', 4, null,
    'It lifts the hand limit, which is why the hand-limit house rule quotes no maximum.'),
  CX('oracle', 'Curse of the Oracle', 4, null,
    'Needs a coin to flip.'),
  CX('passenger_princess', 'Curse of the Passenger Princess', 4, null,
    "The pack's own rules bar it with a single seeker. Player count is not part of the map.",
    '', { minSeekers: 2 }),
  CX('pong_champion', 'Curse of the Pong Champion', 4, null,
    'Needs a die and a cup-sized container.'),
  CX('prophet', 'Curse of the Prophet', 4, null, ''),
  CX('prosperous_home', 'Curse of the Prosperous Home', 4, null,
    'It widens the hiding zone, so redraw the circle when it is cast; the zone numbers on ' +
    'this page are for the printed radius.'),
  CX('rewind', 'Curse of the Rewind', 4, null,
    'The hider has to note where each question was asked.'),
  CX('runner', 'Curse of the Runner', 4, null, ''),
  CX('seventh_seal', 'Curse of the Seventh Seal', 4, null, ''),
  CX('shark', 'Curse of the Shark', 4, null, ''),
  CX('sniper', 'Curse of the Sniper', 4, null,
    'If the seekers fail it the hand limit goes, which is why the hand-limit house rule ' +
    'quotes no maximum.'),
  CX('soothsayer', 'Curse of the Soothsayer', 4, null, ''),
  CX('strider', 'Curse of the Strider', 4, null, ''),
  CX('strongman', 'Curse of the Strongman', 4, null, ''),
  CX('tiny_home', 'Curse of the Tiny Home', 4, null,
    'It halves the hiding zone, and it cannot be cast from outside the smaller circle.'),
  CX('trickster', 'Curse of the Trickster', 4, null, ''),
  CX('untethered_spirit', 'Curse of the Untethered Spirit', 4, null,
    'Its casting cost is transcribed without an explanation. Agree what it means before you ' +
    'shuffle.'),
  CX('void', 'Curse of the Void', 4, null,
    'Needs a die, which belongs in the what-to-pack list.'),
  CX('zipped_lip', 'Curse of the Zipped Lip', 4, null,
    'It limits how seekers talk to each other, so it does nothing with one seeker.',
    '', { minSeekers: 2 }),
]);

// Expansion Pack Vol. 1 as counts. The ON-only house rules (rules/score.js) and the guide
// (render/strategy.js) read every pack number from here and print it through lib/core.js
// num() / pct(); no renderer adds, divides or hard-codes one. No card face is stored.
//
// SOURCES AND CONFIDENCE
//   added.total 80                     host post (read only as a search snippet) and the community
//                                      breakdown, consistent with the store listing's 95 cards
//                                      = 80 + 14 alternate-unit twins + 1 rules card. MEDIUM-HIGH.
//   added.curse 50                     second store listing and host post (both seen as search
//                                      snippets); matched by community box inventories. HIGH.
//   curseSources 30 / 20               30 curses are clarified on the official reference-rules page;
//                                      20 are known only from community transcriptions. HIGH (count).
//   other added.* counts, powerups[].count, percentBonuses[].count, twinCurseIds
//                                      ONE community spreadsheet (and its copies) plus a box
//                                      inventory that may share its data. The second curse
//                                      transcription covers curses only, so these are NOT
//                                      two-family values. MEDIUM, not official.
//   percentBonuses[].share             same community sources; the scoring RULE is official. MEDIUM.
//   powerups draw2_expand2.expandBy 2  official (it raises the hand limit by two). HIGH.
//   base.curse 24                      asserted against CURSES. base.total 100, timeBonus 55,
//                                      powerup 21: community counts of the base box; the repo's
//                                      rulebook files print no per-type counts. MEDIUM.
//   baseHand                           GUIDE.md (six-card hand) and HIDING.md (Draw 1, Expand 1).
//   rulebookShare                      HIDING.md, Customizing Your Deck: about half time bonuses,
//                                      a quarter powerups, a quarter curses.
//   handLimitLifters                   Open Mind: community transcriptions only (not among the 30).
//                                      Sniper: officially clarified card, but the hand-limit effect
//                                      itself is from the transcriptions.
//   unsettledAboveSmall                Express Route: the two transcriptions agree on the Small cost
//                                      and disagree on Medium and Large.
//   DELIBERATELY ABSENT                the fixed black bonus's minutes (its Small value is suspect);
//                                      a time trap's growth figures (one transcription); the Express
//                                      Route cost; any effect for Discard Me or Nothing (one
//                                      transcription each; not modelled).
const VOL1_BASE = Object.freeze({ total: 100, timeBonus: 55, powerup: 21, curse: 24 });
const VOL1_ADDED = Object.freeze({
  total: 80, curse: 50, timeBonusFixed: 4, timeBonusPercent: 8, timeTrap: 5, powerup: 8, nothing: 5,
});
const VOL1_POOL = Object.freeze({
  total: VOL1_BASE.total + VOL1_ADDED.total,   // 180
  curse: VOL1_BASE.curse + VOL1_ADDED.curse,   // 74
});
export const EXPANSION_DECK = Object.freeze({
  pack: 'vol1',
  label: 'Expansion Pack Vol. 1',
  short: 'Vol. 1',
  base: VOL1_BASE,
  added: VOL1_ADDED,
  pool: VOL1_POOL,
  // Curses as a share of everything shuffled together, a fraction for pct(). Data, so no
  // renderer divides. Time traps and Nothing are not bucketed: doing so is a fan convention.
  poolCurseShare: VOL1_POOL.curse / VOL1_POOL.total,   // pct(x, 0) → '41%'
  rulebookShare: Object.freeze({ timeBonus: 0.5, powerup: 0.25, curse: 0.25 }),
  curseSources: Object.freeze({ official: 30, community: 20 }),
  // Curses printed as an imperial card AND a metric card. A deck holds only ONE of the two
  // cards for each curse (the one in the group's units), never both. Sorted ids.
  twinCurseIds: Object.freeze([
    'blind_wanderer', 'curious_explorer', 'freewheeler', 'grass_toucher', 'hide_and_seek_ception',
    'landline', 'long_shot', 'plagued_word', 'planespotter', 'pong_champion', 'post_office',
    'quill', 'seabird', 'shrewd_critic',
  ]),
  percentBonuses: Object.freeze([
    Object.freeze({ share: 0.05, count: 4 }),
    Object.freeze({ share: 0.10, count: 4 }),
  ]),
  powerups: Object.freeze([
    Object.freeze({ key: 'discard3_draw4', name: 'Discard 3, Draw 4', count: 4, expandBy: 0 }),
    Object.freeze({ key: 'draw2_expand2', name: 'Draw 2, Expand 2', count: 2, expandBy: 2 }),
    // Effect known from one transcription; not modelled.
    Object.freeze({ key: 'discard_me', name: 'Discard Me', count: 2, expandBy: 0 }),
  ]),
  baseHand: Object.freeze({ limit: 6, expandName: 'Draw 1, Expand 1', expandBy: 1 }),
  handLimitLifters: Object.freeze(['open_mind', 'sniper']),
  timeTrap: Object.freeze({ count: 5 }),
  unsettledCurseIds: Object.freeze(['express_route', 'five_minute_king', 'untethered_spirit']),
  // Unsettled only above a Small game: no chip and no house-rule mention on a Small run.
  unsettledAboveSmall: Object.freeze(['express_route']),
});

// Where the pack's sources are silent, thin or disagree and this code decides. Appended to
// INTERPRETATIONS by `buildProvenance` only on a run with the pack on; same row shape and
// the same lead rule. Declared after the constants its `data` quotes.
export const EXPANSION_INTERPRETATIONS = Object.freeze([
  { id: 'vol1_sources', lead: 'Where Vol. 1 values come from',
    affects: Object.freeze(['every Expansion Pack Vol. 1 row', 'the hider deck']),
    text: 'No official source prints the Expansion Pack Vol. 1 card faces. The official reference ' +
          'rules clarify 30 of its 50 curses and define its two new card types, and say that Draw 2, ' +
          'Expand 2 raises the hand limit by two. The 50 curses and the 80 new cards are the ' +
          'publisher\'s own figures, seen here only in search snippets. The other 20 curses, and ' +
          'every curse cost, distance and duration, come from two players\' transcriptions of the ' +
          'printed cards; a value is used only where the two agree, and whether they are ' +
          'independent is not proven. Card counts by type and the percentage values come from one ' +
          'community spreadsheet and box inventories that may share its data. This page stores no ' +
          'card text: each row paraphrases the one condition that decides it.',
    data: Object.freeze({ curses: 50, officiallyClarified: 30, communityOnly: 20, addedCards: 80 }) },
  { id: 'vol1_tiers_are_our_call', lead: 'No official removals for Vol. 1',
    affects: Object.freeze(['archaeologist', 'post_office', 'queue', 'quill', 'shrewd_critic',
      'every Expansion Pack Vol. 1 action']),
    text: 'The base rulebook names four curses to take out under stated conditions: no bridges, ' +
          'poor Street View coverage, or a game where nobody wants to spend money. Expansion Pack ' +
          'Vol. 1 has no such line for any curse, so no expansion curse is tier 1 and every ' +
          'take-it-out or flag on an expansion row is this page\'s judgement. A curse whose need is ' +
          'real but unmapped (handwriting, queues, star ratings, passers-by and cash) is listed as ' +
          'tier 3 with no count, never given an invented one. Post Office and Archaeologist read ' +
          'map layers that older map files do not carry; on those files they are listed the same ' +
          'way. Tier 3 also holds a row that is not geography, as the base game\'s Labyrinth is; ' +
          'Anonymous Benefactor sits there so the no-spending switch can reach it.' },
  { id: 'vol1_distance_gates', lead: 'Casting distances against the map',
    affects: Object.freeze(['blind_wanderer', 'freewheeler', 'landline', 'plagued_word']),
    text: 'Four Expansion Pack Vol. 1 curses can be cast only while the seekers are at least a ' +
          'printed distance from the hider. Each ships as a mile card and a kilometre card whose ' +
          'distances are not exact conversions, so the shorter of the two is used. The curse is ' +
          'removed only when that distance exceeds the farthest apart the two sides can be on this ' +
          'map: the stations\' diameter plus one hiding-zone radius at each end, or the border\'s ' +
          'diagonal plus one hiding-zone radius where that is longer. This assumes both sides stay ' +
          'inside the border, as the thermometer row does; the rulebook says so only for the hider. ' +
          'With no border box the distance is not checked and nothing is removed. A curse is ' +
          'flagged, not removed, at 0.7 of that reach or more, because then only near-opposite ' +
          'ends of the map qualify. That share is our threshold, not a rule, and the distances ' +
          'themselves are known only from players\' transcriptions.',
    data: Object.freeze({ rareShare: VOL1_GATE_RARE_SHARE, zoneRadiiAllowed: 2,
      gates: EXPANSION_DISTANCE_GATES }) },
  { id: 'vol1_counts_warn_only', lead: 'Vol. 1 map counts only warn',
    affects: Object.freeze(['archaeologist', 'bargain_hunter', 'curious_explorer', 'grass_toucher',
      'planespotter', 'pomologist', 'post_office', 'seabird']),
    text: 'Eight Expansion Pack Vol. 1 curses read an OpenStreetMap count, and none is removed on ' +
          'a zero, because none of those zeros proves the card uncastable. The rulebook states that ' +
          'places outside the map do not exist in its sections on answering questions; this page ' +
          'does not stretch that to these casting costs, so a museum, an airport, a post office or ' +
          'water just past the border can still pay one. This narrows the border rule for these ' +
          'eight rows only: base rows, Water Weight included, keep the stricter reading. Museums ' +
          'are counted only when named, and a map app may call more places a museum; opening hours ' +
          'are not checked for museums or post offices. Seabird accepts any natural or man-made ' +
          'water the map shows, which is wider than the count. Shops selling goods, fruit sellers, ' +
          'historic structures and green cover stand in for a discount, a fruit, a datable ' +
          'structure and ground away from named streets; they are not gates. Map files built ' +
          'before the shop and fruit-seller layers fall back to every shop and every grocery, and ' +
          'on those files Post Office and Archaeologist have no count. The green-cover count is ' +
          'the base game\'s animal-habitat count, which also takes in named water, so it can read ' +
          'above zero where no green space is mapped.' },
  { id: 'vol1_spending_curses', lead: 'Two Vol. 1 curses cost money',
    affects: Object.freeze(['anonymous_benefactor', 'post_office']),
    text: 'Two Expansion Pack Vol. 1 curses cost money. Post Office makes the seekers pay postage, ' +
          'and Anonymous Benefactor makes both sides give away a unit of cash. The pack flags ' +
          'neither, so they join the base game\'s no-spending switch as this page\'s call. Curses ' +
          'that only ask the seekers to find or visit something (a discount, a fruit, a museum, a ' +
          'well-rated place) are not counted as spending; a museum that charges entry can be ' +
          'waited out at its door.' },
  { id: 'vol1_two_seekers_reading', lead: 'Four curses need two seekers',
    affects: Object.freeze(['hide_and_seek_ception', 'mind_meld', 'passenger_princess', 'zipped_lip']),
    text: 'The Expansion Pack Vol. 1 rules bar Passenger Princess with a single seeker. ' +
          'Hide-And-Seek-Ception, Mind Meld and Zipped Lip carry no such line, but each has one ' +
          'seeker act on or with another, so this page reads them the same way. Player count is not ' +
          'a property of the map, so none is removed: a house rule lists them instead.' },
  { id: 'vol1_station_clearance', lead: 'Ground away from every station',
    affects: Object.freeze(['hide_and_seek_ception']),
    text: 'Hide-And-Seek-Ception can be cast only while the seekers are off transit and well away ' +
          'from every station. Its two printings give 1,000 ft and 300 m, which are not the same ' +
          'distance, so the shorter, 300 m, is used. Every stop this map serves in play counts as a ' +
          'station: the stops hiding zones are drawn on. Stops left out of play are not counted, ' +
          'which can only add open ground. The border, the box or the circle as drawn, is cut into ' +
          'a grid. The row reads none only when every cell lies wholly within 300 m of one stop, so ' +
          'that zero is exact; the share it prints counts the cells whose centre is 300 m or more ' +
          'from every stop, an estimate rather than a bound. It reads distance, not ground: water, ' +
          'motorways and private land all count as open, and the reading assumes the seekers stay ' +
          'inside the border. On a border this page infers, the box or circle reaches one ' +
          'hiding-zone radius past the outermost stops, and at the rulebook\'s radii that is more ' +
          'than 300 m, so the strip along its edge is far from every stop by construction and none ' +
          'can be read only on a border you draw. The row is flagged when no ground qualifies or ' +
          'the share is under 0.05, and the curse is never removed. That threshold is our call, ' +
          'not a rule.',
    data: Object.freeze({ clearanceM: VOL1_STATION_CLEARANCE_M,
      printings: EXPANSION_STATION_CLEARANCE, rareShare: VOL1_CLEAR_GROUND_RARE_SHARE }) },
  { id: 'vol1_unsettled_costs', lead: 'Three Vol. 1 costs are unsettled',
    affects: Object.freeze(['express_route', 'five_minute_king', 'untethered_spirit']),
    text: 'Three Expansion Pack Vol. 1 casting costs are not settled. Express Route: the two ' +
          'transcriptions agree on its cost in a Small game and disagree in Medium and Large ' +
          'games, so this page prints no cost and your own card decides. Untethered Spirit: its ' +
          'cost is transcribed without any explanation of what it means. 5-Minute King: its cost ' +
          'names five-minute time bonuses, and what that means outside a Large game is unknown. ' +
          'Rewind is not on this list: its cost wording reads oddly, but both transcriptions match ' +
          'and it only needs the group to agree when it applies. No verdict on this page depends ' +
          'on any of these; agree a reading at the table.' },
  { id: 'vol1_full_pool', lead: 'Full pool, not a built deck',
    affects: Object.freeze(['the deck-mix house rule', 'the guide\'s deck tip']),
    text: 'Expansion Pack Vol. 1 is sold as a deck-customising kit but publishes no procedure for ' +
          'mixing it into the base deck. This page counts all 80 playable expansion cards added to ' +
          'the 100-card base deck, with only one unit version of each of the 14 twinned curses, and ' +
          'compares that 180-card pool with the base rulebook\'s suggested mix. The per-type counts ' +
          'for both boxes come from community inventories, not from an official list.',
    data: Object.freeze({ baseCards: 100, addedCards: 80, poolCards: 180, twinCurses: 14 }) },
  { id: 'vol1_trap_details', lead: 'Time-trap details partly unconfirmed',
    affects: Object.freeze(['the time-trap house rule', 'the guide\'s hub tip']),
    text: 'Officially an Expansion Pack Vol. 1 time trap goes on a transit station that is a valid ' +
          'hiding zone, leaves the hand when placed, and adds its time at once. That its location ' +
          'is announced, that it grows over time, and that it pays when the seekers visit or ride ' +
          'through come from one transcription of the card; the official photo shows that ' +
          'structure but no numbers, so this page prints none. The guide\'s advice to trap the ' +
          'station most routes pass through is our inference from the hub share, not a rule.' },
].map(Object.freeze));

// ── shape assertions for the pack; the base ones above stay literal ───────────

/** House-rule ids of rules/score.js that an interpretation id must never equal. */
const VOL1_HOUSE_RULE_IDS = Object.freeze(['hand_limit', 'no_spending_toggle',
  'vol1_deck_mix', 'vol1_percent_bonuses', 'vol1_time_traps', 'vol1_two_seekers',
  'vol1_unsettled_cards']);

{
  const ids = EXPANSION_CURSES.map((c) => c.id);
  const idSet = new Set(ids);
  const interpIds = EXPANSION_INTERPRETATIONS.map((r) => r.id);
  const sortedIds = (rows) => rows.map((c) => c.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  assert(EXPANSION_CURSES.length === 50,
    `Vol. 1 curse list is ${EXPANSION_CURSES.length}, expected 50`);
  assert(idSet.size === 50, 'duplicate Vol. 1 curse id');
  const taken = new Set([...CURSES.map((c) => c.id), ...QUESTIONS.map((q) => q.id),
    ...INTERPRETATIONS.map((r) => r.id), ...interpIds]);
  for (const id of ids) {
    assert(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(id), `Vol. 1 curse id ${id} is not snake_case`);
    assert(!taken.has(id), `Vol. 1 curse id ${id} collides with a base or interpretation id`);
  }
  // Keeps the unconditional CURSE_NAME widening in rules/score.js safe with the pack off.
  for (const row of INTERPRETATIONS) {
    assert(!row.affects.some((a) => idSet.has(a)),
      `base interpretation ${row.id} names a Vol. 1 curse id`);
  }
  assert(new Set(CURSES.concat(EXPANSION_CURSES).map((c) => c.name)).size === 74,
    'curse names are not unique across the base deck and Vol. 1');
  assert(
    same(sortedCounts(EXPANSION_CURSES.map((c) => c.tier)), [[2, 4], [3, 13], [4, 33]]),
    'Vol. 1 curse tier counts moved',
  );
  for (const c of EXPANSION_CURSES) {
    assert(c.tier <= 2 ? c.test !== '' && wordCount(c.test) <= 8 : c.test === '',
      `Vol. 1 curse ${c.id} test must be 1–8 words on tier 2 and empty otherwise`);
    assert(c.predicateKey === null || EXPANSION_PREDICATE_KEYS.includes(c.predicateKey),
      `Vol. 1 curse ${c.id} has an unknown predicate key`);
    assert(c.pack === 'vol1' && typeof c.spending === 'boolean'
      && (c.minSeekers === 1 || c.minSeekers === 2), `Vol. 1 curse ${c.id} flags are malformed`);
  }
  assert(same(sortedIds(EXPANSION_CURSES.filter((c) => c.spending)),
    ['anonymous_benefactor', 'post_office']), 'Vol. 1 spending curses moved');
  assert(same(sortedIds(EXPANSION_CURSES.filter((c) => c.minSeekers === 2)),
    ['hide_and_seek_ception', 'mind_meld', 'passenger_princess', 'zipped_lip']),
  'Vol. 1 two-seeker curses moved');
  assert(same(Object.keys(EXPANSION_DISTANCE_GATES),
    sortedIds(EXPANSION_CURSES.filter((c) => c.predicateKey === 'distance_gate'))),
  'EXPANSION_DISTANCE_GATES does not match the distance-gated curses');
  for (const g of Object.values(EXPANSION_DISTANCE_GATES)) {
    assert(g.mi.length === 3 && g.km.length === 3
      && [...g.mi, ...g.km].every((v) => Number.isFinite(v) && v > 0),
    'a Vol. 1 distance gate needs three positive values per unit');
  }
  assert(VOL1_GATE_RARE_SHARE > 0 && VOL1_GATE_RARE_SHARE < 1, 'VOL1_GATE_RARE_SHARE out of range');
  // ── Hide-And-Seek-Ception's station clearance ──
  const SC = EXPANSION_STATION_CLEARANCE;
  assert(Object.isFrozen(SC) && same(Object.keys(SC), ['ft', 'm'])
    && [SC.ft, SC.m].every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0),
  'EXPANSION_STATION_CLEARANCE needs two positive printings, frozen');
  assert(VOL1_STATION_CLEARANCE_M === Math.min(SC.ft * 0.3048, SC.m)
    && VOL1_STATION_CLEARANCE_M === 300,
  'VOL1_STATION_CLEARANCE_M is not the shorter printing in metres');
  assert(VOL1_CLEAR_GROUND_RARE_SHARE > 0 && VOL1_CLEAR_GROUND_RARE_SHARE < 1,
    'VOL1_CLEAR_GROUND_RARE_SHARE out of range');
  assert(same(sortedIds(EXPANSION_CURSES.filter((c) => c.predicateKey === 'station_clearance')),
    ['hide_and_seek_ception']), 'only Hide-And-Seek-Ception reads the station clearance');

  // ── the deck's own arithmetic ──
  const D = EXPANSION_DECK;
  const sum = (rows) => rows.reduce((n, r) => n + r.count, 0);
  assert(D.base.timeBonus + D.base.powerup + D.base.curse === D.base.total,
    'Vol. 1 base deck counts do not add up');
  assert(D.added.curse + D.added.timeBonusFixed + D.added.timeBonusPercent + D.added.timeTrap
    + D.added.powerup + D.added.nothing === D.added.total, 'Vol. 1 added counts do not add up');
  assert(D.base.curse === CURSES.length, 'EXPANSION_DECK.base.curse is not the base curse deck');
  assert(D.added.curse === EXPANSION_CURSES.length, 'EXPANSION_DECK.added.curse is not the pack');
  assert(D.curseSources.official + D.curseSources.community === D.added.curse,
    'Vol. 1 curse sources do not add up');
  assert(D.pool.total === D.base.total + D.added.total && D.pool.total === 180
    && D.pool.curse === D.base.curse + D.added.curse && D.pool.curse === 74,
  'Vol. 1 pool counts moved');
  assert(D.poolCurseShare === D.pool.curse / D.pool.total, 'Vol. 1 pool curse share drifted');
  assert(sum(D.powerups) === D.added.powerup, 'Vol. 1 powerup counts do not add up');
  assert(sum(D.percentBonuses) === D.added.timeBonusPercent,
    'Vol. 1 percentage bonus counts do not add up');
  assert(D.timeTrap.count === D.added.timeTrap, 'Vol. 1 time trap count drifted');
  assert(D.twinCurseIds.length === 14 && new Set(D.twinCurseIds).size === 14
    && same(D.twinCurseIds, [...D.twinCurseIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    && D.twinCurseIds.every((id) => idSet.has(id)), 'Vol. 1 twin curse list is malformed');
  assert(Object.keys(EXPANSION_DISTANCE_GATES).every((id) => D.twinCurseIds.includes(id)),
    'every distance-gated Vol. 1 curse is a twin');
  assert([...D.unsettledCurseIds, ...D.handLimitLifters].every((id) => idSet.has(id)),
    'EXPANSION_DECK names a curse that is not in the pack');
  assert(D.unsettledAboveSmall.every((id) => D.unsettledCurseIds.includes(id)),
    'unsettledAboveSmall must be a subset of unsettledCurseIds');

  // ── the pack's interpretations ──
  const baseInterp = new Set(INTERPRETATIONS.map((r) => r.id));
  assert(new Set(interpIds).size === interpIds.length, 'duplicate Vol. 1 interpretation id');
  for (const row of EXPANSION_INTERPRETATIONS) {
    assert(!baseInterp.has(row.id) && !VOL1_HOUSE_RULE_IDS.includes(row.id),
      `Vol. 1 interpretation ${row.id} collides with a base interpretation or a house rule`);
    assert(typeof row.lead === 'string' && row.lead !== '' && wordCount(row.lead) <= 6
      && !row.lead.endsWith('.'),
    `interpretation ${row.id} lead must be 1–6 words with no trailing period`);
    for (const digits of row.lead.match(/\d+/g) || []) {
      assert(row.text.includes(digits), `interpretation ${row.id} lead quotes a number its text lacks`);
    }
  }
  const textOf = (id) => EXPANSION_INTERPRETATIONS.find((r) => r.id === id).text;
  for (const [id, values] of [
    ['vol1_sources', [D.curseSources.official, D.added.curse, D.curseSources.community,
      D.added.total]],
    ['vol1_full_pool', [D.added.total, D.base.total, D.pool.total, D.twinCurseIds.length]],
    ['vol1_distance_gates', [VOL1_GATE_RARE_SHARE]],
    ['vol1_station_clearance', [VOL1_CLEAR_GROUND_RARE_SHARE, VOL1_STATION_CLEARANCE_M, '1,000']],
  ]) {
    for (const v of values) {
      assert(textOf(id).includes(String(v)), `interpretation ${id} no longer quotes ${v}`);
    }
  }
}
