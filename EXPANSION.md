# Expansion Pack Vol. 1

How this tool reads the *Hide and Seek* **Expansion Pack Vol. 1**: what the pack adds, what each of
its 50 curses needs from a map, and why each one is tiered the way it is.

**This file is not a mirror.** `GUIDE.md`, `HIDING.md` and `SEEKING.md` are renderings of the
rulebook and stay the authority on the base game. This file is a paraphrased reference written for
this tool, and the authority on expansion rules **only**. It contains no card text, no card images
and no song lyrics: every line describes the one condition that decides a row, in this tool's own
words. The cards and the official reference rules are where the real wording lives.

It is named for Vol. 1 on purpose. A separate Expert Mode Expansion Pack exists and is out of
scope; every identifier here (`expansionVol1`, `pack: 'vol1'`, the label "Expansion Pack Vol. 1")
says which pack it means.

Section numbers below (§08 for the curse deck, §09 for the sources) follow `CONTRACT.md` and the
code. The page numbers its cards from 01 as they render, so the curse card reads 06 there.

---

## 1. What the switch does

| Piece | Behaviour |
|---|---|
| Option | `expansionVol1`, a boolean, default `false` |
| Landing control | A switch, *Play with Expansion Pack Vol. 1*, always visible between the bring-your-own card and Advanced |
| Provenance | `--expansion-vol1` is in `argv` only when on. There is no new `Provenance` field |
| After a run | §08 ends with a *Re-run with Expansion Pack Vol. 1* / *Re-run without it* button. It is the second sanctioned writer of `jltg.rerun`: the handoff shape is unchanged and only `options.expansionVol1` flips |

**Off is the base game, exactly.** With the flag false or absent the report is byte-identical to a
build that has never heard of the pack, apart from `report.opts` carrying the key. This is the
invariant the whole feature rests on, the way a one-source run rests on `mergeFeeds([f]) === f`.

**On**, the report gains:

- **50 curse rows**, appended after the 24 base rows. 6 read map counts every run already fetches,
  so there are zero new requests and no world rebuild; 4 read the map's width and border box; the
  other 40 are notes.
- **Two house rules reworded** (`hand_limit`, `no_spending_toggle`) and **five new ones**
  (`vol1_two_seekers`, `vol1_deck_mix`, `vol1_unsettled_cards`, `vol1_percent_bonuses`,
  `vol1_time_traps`).
- **Nine interpretation rows** in §09.

Questions, scoring, zones and fitness are untouched. The expansion audit runs behind its own error
guard, so a failure there costs the 50 rows and nothing else.

---

## 2. Sources, and how far to trust them

Official material is thin. Most of what is known about the cards comes from players.

| Source | What it settles | Confidence |
|---|---|---|
| The official reference rules, <https://rules.jetlagthegame.com/expansion/> | Clarifications for 30 of the 50 curses; how percentage bonuses score; how time traps are placed; that minute costs are paid in whole cards; what off-transit, frozen, curse-caused vetoes and triple rewards mean; when Empty Mind is played; play restrictions for Passenger Princess and Tiny Home; that Draw 2, Expand 2 raises the hand limit by two | Official |
| The store listing, <https://store.nebula.tv/products/jet-lag-the-game-expansion-pack-vol-1> | 95 cards, imperial and metric | Official |
| A second listing and the host's announcement | 50 curses; 80 new cards | Official figures, but seen here only as search snippets |
| One product photo | One curse legible; a time trap and a percentage card partly visible | Official, and nearly empty |
| Community family A: a community spreadsheet and its copies, one of which also transcribed the non-curse cards from a physical box | Every curse's cost, distance and duration; card counts by type; the percentage values; every non-curse card detail | Players' transcription |
| Community family B: a second web transcription, curses only, self-described as hastily made | The same curse values, independently typed or not | Players' transcription |
| A physical-box inventory | Names and counts | Corroborates A, and may share its data |

**What rests on what.**

- A curse cost, distance or duration is used only where families A and B agree. Whether the two are
  independent is **not proven**: their wording is nearly identical, which fits two faithful copies
  of the same cards and also fits one copying the other. Their agreement is strong, not official.
- Card counts by type, the percentage values and every non-curse card detail come from family A and
  the inventory alone. Family B has no non-curse data, so these are not two-source values.
- The base-rulebook facts used here (the six-card hand, Draw 1 Expand 1, the customising mix, the
  four base removal lines) come from `GUIDE.md` and `HIDING.md` in this repo.

The tables below use four confidence words: **official**, **two transcriptions agree**, **one
transcription**, **unresolved**.

Ignored for values: house-ruled datasets, AI-written or invented card lists, and numbers from the
show's own version of the game.

---

## 3. What is in the pack

Counts only. `EXPANSION_DECK` in `rules/catalogue.js` is the single home of these numbers, and its
header comment lists what it deliberately leaves out.

| Card type | Count | Confidence |
|---|---|---|
| Curses | 50 | Official figure, matched by community inventories |
| Fixed large time bonuses | 4 | One transcription |
| Percentage time bonuses | 8: 4 at 5%, 4 at 10% | One transcription |
| Time traps | 5 | One transcription |
| Powerups | 8: 4 Discard 3 Draw 4, 2 Draw 2 Expand 2, 2 Discard Me | One transcription |
| Nothing | 5 | One transcription |
| **Playable cards** | **80** | Official figure, consistent with the rows above |
| Alternate-unit twin curses | 14 | One transcription |
| Rules card | 1 | One transcription |
| **In the box** | **95** | Official |

**The 14 twins.** Fourteen curses are printed twice, once in miles and once in kilometres, and the
two cards' values are not exact conversions of each other: Blind Wanderer, Curious Explorer,
Freewheeler, Grass-Toucher, Hide-And-Seek-Ception, Landline, Long Shot, Plagued Word, Planespotter,
Pong Champion, Post Office, Quill, Seabird and Shrewd Critic. A deck holds one of the two cards for
each, the one in your group's units, never both.

---

## 4. New card types and rule changes

All paraphrased. No questions are added or changed.

| Card or rule | What is known | Confidence |
|---|---|---|
| Percentage time bonus | Worth its share of the hiding time excluding every other bonus; scored at the end of the round; several cards add and never compound | Official (the rule); one transcription (the face values and counts) |
| Time trap | Goes only on a transit station that is a valid hiding zone; leaves the hand when placed; any time it earns is added at once; passing through a station means riding a line that physically runs through it | Official |
| Time trap, the rest | That its location is announced, that it grows over time, and what makes it pay out | One transcription. This tool prints no growth numbers |
| Fixed large time bonus | A flat number of minutes by game size | One transcription. The Small value breaks the base deck's pattern and is suspect, so this tool stores none of the three |
| Discard 3, Draw 4 | A powerup | One transcription |
| Draw 2, Expand 2 | A powerup; expands the hand limit by 2 | Official (the expand-by-2) |
| Discard Me, Nothing | Effects known from one transcription each | One transcription. Not modelled |
| Minute-denominated costs | Paid in whole cards, so overpaying is allowed | Official |
| Hand limit | Starts at 6. No maximum is claimed once Open Mind or a failed Sniper is in play, because both lift the limit altogether | Two transcriptions agree on both effects; neither is official, so the house rule is marked *Our call* when the pack is on |

---

## 5. How this tool tiers the 50 curses

The tier meanings are the base deck's, unchanged:

| Tier | Meaning | Expansion curses |
|---|---|---|
| 1 | The rulebook says remove it | 0 |
| 2 | A measured zero, or the map's geometry, makes the casting cost impossible, and the measure fails safe. Removed | 4 |
| 3 | A map-dependent signal. Flagged at most, never removed | 13 |
| 4 | Not map-contingent | 33 |

**Tier 1 is empty.** The base rulebook names four curses to take out under stated conditions: no
bridges, poor Street View coverage, or a group that does not want to spend money. The pack has no
such line for any curse, so every take-it-out and every flag on an expansion row is this tool's
call (interpretation `vol1_tiers_are_our_call`).

### Tier 2: four distance-gated casting costs

Blind Wanderer, Freewheeler, Landline and Plagued Word can be cast only while the seekers are at
least a printed distance from the hider. A map with no two points that far apart can never pay the
cost.

| Curse | Miles card, S / M / L | Kilometre card, S / M / L | Gate used, S / M / L |
|---|---|---|---|
| Blind Wanderer | 2 / 6 / 20 | 4 / 12 / 30 | 2 mi / 6 mi / 30 km (3,218.7 / 9,656.1 / 30,000 m) |
| Freewheeler | 2 / 5 / 50 | 4 / 8 / 80 | 2 mi / 8 km / 80 km (3,218.7 / 8,000 / 80,000 m) |
| Landline | 2 / 5 / 50 | 4 / 8 / 80 | 2 mi / 8 km / 80 km (3,218.7 / 8,000 / 80,000 m) |
| Plagued Word | 1 / 3 / 25 | 2 / 6 / 40 | 1 mi / 3 mi / 40 km (1,609.3 / 4,828.0 / 40,000 m) |

Two transcriptions agree on every number in that table; none of the four curses is among the 30
the official page clarifies. The values live in `EXPANSION_DISTANCE_GATES`.

**The rule fails safe four ways.**

- **The shorter twin.** Of the mile card and the kilometre card, the gate is whichever is shorter
  in metres.
- **The longer reach.** The gate is compared against the farthest apart the two sides can be on
  this map: the stations' diameter plus one hiding-zone radius at each end, or the border's
  diagonal plus one hiding-zone radius where that is longer.
- **A strict comparison.** The curse is removed only when the gate is greater than that reach.
- **No box, no removal.** A missing diameter or border box means the distance was not checked: the
  row warns with `not_evaluated` and stays in the deck.

A gate at or above 0.7 of the reach is **flagged, not removed**, because then only near-opposite
ends of the map qualify. That share (`VOL1_GATE_RARE_SHARE`) is this tool's threshold, not a rule.

One assumption is stated rather than hidden: the seekers stay inside the border. The rulebook
confines only the hider, and the base thermometer row already reads it the same way. The row
prints the map's reach in the gate's own unit, miles or kilometres. Interpretation
`vol1_distance_gates` carries all of this on the page.

### Tier 3 with a count: six rows that only warn

| Curse | Count read | Stands in for |
|---|---|---|
| Bargain Hunter | Shops | A written discount |
| Curious Explorer | Named museums | A museum that is staying open |
| Grass-Toucher | Green cover: parks, reserves, woodland, meadow, plus named water (the base `animal_habitat` count, reused as it is) | Ground away from named streets |
| Planespotter | Commercial airports inside the border | An airport within the card's reach |
| Pomologist | Groceries | A fruit to find |
| Seabird | Marked water plus coast | Water the map shows |

**None of them is removed on a zero**, because none of those zeros proves the card uncastable:

- These costs are conditions on where the **seekers** are, and each card's reach crosses the
  border. A museum, an airport or water just past the edge can still pay one.
- Museums are counted only when named, and a map app may call more places a museum.
- Seabird accepts natural or man-made water, which is wider than the count.
- Shops, groceries and green cover are stand-ins, not gates. The green-cover count is the base
  deck's animal-habitat count, so it also takes in named water and over-counts for Grass-Toucher:
  a map with a named lake and no green space reads above zero. A predicate of its own would have
  needed new wiring, which this pack does not add.

This narrows the in-border rule for these six rows only. Base rows, Water Weight included, keep the
stricter reading (interpretation `vol1_counts_warn_only`).

**Absent is not zero.** A count whose layer was not read is `null` with a degrade, never `0`. The
Seabird sum is answered only when both of its terms were measured.

### Tier 3 without a count: seven rows

| Curse | Why nothing is measured |
|---|---|
| Anonymous Benefactor | Needs passers-by and a unit of cash; foot traffic is not mapped |
| Archaeologist | Building ages are not in the map files |
| Hide-And-Seek-Ception | Ground away from every station is not computed, and player count is not a map property |
| Post Office | Post offices are not in the map files, and adding them would be a new request |
| Queue | Nothing mapped says where people queue |
| Quill | Handwritten lettering is not mapped |
| Shrewd Critic | Star ratings have no OpenStreetMap equivalent |

These rows are listed with no count rather than given an invented one. Anonymous Benefactor sits
here, not in tier 4, for a structural reason: the no-spending switch reaches only the main curse
table, and tier 4 renders in a separate one. Base Labyrinth is the precedent for a tier-3 row that
is not geography.

### Three that look like gates and are not

- **Long Shot** has a distance too, but it is a maximum, which the seekers reach as they close in.
  No map rules it out, so it is deliberately absent from `EXPANSION_DISTANCE_GATES`.
- **Impenetrable Fog** needs street crossings, but its cost is a die roll no map blocks, so it has
  no street test.
- **Seabird** reads the same water layer as base Water Weight, which removes on a zero. Seabird
  does not, for the two reasons above: its reach crosses the border and its definition of water is
  wider than the layer.

---

## 6. Every curse

All 50, in the audit's order: tier, then id. "Needs" is a paraphrase of the one thing the map or
the table has to supply, or the one note a group needs, never the card's wording. A dash means the
card asks nothing of the map and needs no note.

**One name has no article.** *Curse of Featherless Flight* is spelled as the official reference
page titles it. The sources disagree on the article, and that page settles it. Every other curse in
both decks starts "Curse of the", so helpers that shorten a name strip `/^Curse of (the )?/`. The
table drops the prefix.

| Curse | Tier | Needs | Reads | Verdict | Source | Twin |
|---|---|---|---|---|---|---|
| Blind Wanderer | 2 | Seekers at least a set distance from the hider | Map width and border box | Gate | Two transcriptions agree | Yes |
| Freewheeler | 2 | The same, with a Large-game distance that needs a very large map | Map width and border box | Gate | Two transcriptions agree | Yes |
| Landline | 2 | Freewheeler's distance; then wall outlets the seekers can reach, which nothing measures | Map width and border box | Gate | Two transcriptions agree | Yes |
| Plagued Word | 2 | Seekers at least a set distance from the hider | Map width and border box | Gate | Two transcriptions agree | Yes |
| Anonymous Benefactor | 3 | A unit of cash and a passer-by, on both sides | None | Note. Spending | Two transcriptions agree | No |
| Archaeologist | 3 | A structure whose age someone can source, for both sides | None | Note | Official clarification | No |
| Bargain Hunter | 3 | A written discount found in person, for both sides | Shops | Count | Official clarification | No |
| Curious Explorer | 3 | A museum near the seekers that is staying open | Named museums | Count | Official clarification | Yes |
| Grass-Toucher | 3 | Ground well away from any named street, for both sides | Green cover | Count | Two transcriptions agree | Yes |
| Hide-And-Seek-Ception | 3 | Seekers well away from every station | None | Note. Two or more seekers | Official clarification | Yes |
| Planespotter | 3 | A commercial airport within reach of the seekers | Commercial airports inside the border | Count | Two transcriptions agree | Yes |
| Pomologist | 3 | A fruit of the same kind for the seekers to find; nothing has to be bought | Groceries | Count | Official clarification | No |
| Post Office | 3 | An open post office near the seekers, and postage | None | Note. Spending | Official clarification | Yes |
| Queue | 3 | A real line of people, for both sides | None | Note | Official clarification | No |
| Quill | 3 | Seekers away from stations; then handwritten lettering found in the wild | None | Note | Official clarification | Yes |
| Seabird | 3 | Water the map shows, natural or man-made, near the seekers | Marked water plus coast | Count | Official clarification | Yes |
| Shrewd Critic | 3 | Well-rated places on Google Maps near the seekers | None | Note | Official clarification | Yes |
| Chasm | 4 | A die | None | Note | Two transcriptions agree | No |
| Clone | 4 | — | None | Note | Official clarification | No |
| Data Leak | 4 | — | None | Note | Official clarification | No |
| Divine Blessing | 4 | — | None | Note | Two transcriptions agree | No |
| Empty Mind | 4 | Played the moment it is drawn | None | Note | Official clarification | No |
| Express Route | 4 | — | None | Note. Cost unsettled above Small | Official clarification; cost unresolved | No |
| Featherless Flight | 4 | Paper | None | Note | Official clarification | No |
| 5-Minute King | 4 | — | None | Note. Cost unsettled | Two transcriptions agree; cost unresolved | No |
| Gilded Inquiry | 4 | — | None | Note | Official clarification | No |
| Impenetrable Fog | 4 | A die, and crossings of named streets or paths | None | Note | Official clarification | No |
| Long Shot | 4 | Its distance is a maximum | None | Note | Official clarification | Yes |
| Mind Meld | 4 | — | None | Note. Two or more seekers | Two transcriptions agree | No |
| Non-Dominant Hand | 4 | — | None | Note | Two transcriptions agree | No |
| Okaihau Express | 4 | — | None | Note | Official clarification | No |
| Open Mind | 4 | Lifts the hand limit | None | Note | Two transcriptions agree | No |
| Oracle | 4 | A coin | None | Note | Two transcriptions agree | No |
| Passenger Princess | 4 | — | None | Note. Two or more seekers | Official clarification | No |
| Pong Champion | 4 | A die and a cup-sized container | None | Note | Official clarification | Yes |
| Prophet | 4 | — | None | Note | Two transcriptions agree | No |
| Prosperous Home | 4 | Widens the hiding zone, so redraw the circle | None | Note | Official clarification | No |
| Rewind | 4 | The hider notes where each question was asked | None | Note | Official clarification | No |
| Runner | 4 | — | None | Note | Official clarification | No |
| Seventh Seal | 4 | — | None | Note | Two transcriptions agree | No |
| Shark | 4 | — | None | Note | Official clarification | No |
| Sniper | 4 | A failed attempt lifts the hand limit | None | Note | Official clarification | No |
| Soothsayer | 4 | — | None | Note | Official clarification | No |
| Strider | 4 | — | None | Note | Two transcriptions agree | No |
| Strongman | 4 | — | None | Note | Two transcriptions agree | No |
| Tiny Home | 4 | Halves the hiding zone; cast from inside the smaller circle | None | Note | Official clarification | No |
| Trickster | 4 | — | None | Note | Official clarification | No |
| Untethered Spirit | 4 | — | None | Note. Cost unsettled | Two transcriptions agree; cost unresolved | No |
| Void | 4 | A die | None | Note | Two transcriptions agree | No |
| Zipped Lip | 4 | — | None | Note. Two or more seekers | Official clarification | No |

Verdict key:

- **Gate**: removed when the casting distance exceeds the map's reach, flagged at 0.7 of it or
  more, warned as not checked when the width or the border box is missing.
- **Count**: a measured zero flags the row; it is never removed. An unread count leaves the row in
  with a degrade.
- **Note**: always left in. The row carries the reason nothing is measured, or what to pack.

---

## 7. Spending, player count and unsettled cards

### Spending: two curses

| Curse | What costs money |
|---|---|
| Post Office | Postage |
| Anonymous Benefactor | A unit of cash given away on each side. Not a purchase |

Both stay *leave it in* and flip on §08's no-spending switch, like base Lemon Phylactery. The pack
flags neither, so this is this tool's call (interpretation `vol1_spending_curses`), and the switch
is driven by a `spending` flag on the row, never by a list of ids.

Bargain Hunter, Pomologist, Curious Explorer and Shrewd Critic are **not** spending: finding a
discount or a fruit is not buying it, visiting a place is not paying it, and a museum that charges
entry can be waited out at its door.

### Two or more seekers: four curses

| Curse | Basis |
|---|---|
| Passenger Princess | Official: the pack's rules bar it with a single seeker |
| Hide-And-Seek-Ception | Inferred: one seeker acts on or with another |
| Mind Meld | Inferred, the same way |
| Zipped Lip | Inferred, the same way |

None is ever removed. Player count is not a property of the map and this tool cannot see it, so a
house rule lists the four instead (`vol1_two_seekers`, interpretation `vol1_two_seekers_reading`).

### Unsettled: three costs

| Curse | What is unsettled | Confidence |
|---|---|---|
| Express Route | Its cost above a Small game. The two transcriptions agree on Small and disagree on Medium and Large | Unresolved |
| Untethered Spirit | Its cost is transcribed without any explanation of what it means | Unresolved |
| 5-Minute King | Its cost names five-minute time bonuses, and what that means outside a Large game is unknown | Unresolved |

This tool prints no Express Route cost at any size, and this file does not print either disputed
set of numbers: the owner's card decides. The row is flagged only on Medium and Large runs, because
the Small cost is agreed. The other two are flagged at every size. No verdict depends on any of
the three (interpretation `vol1_unsettled_costs`).

**Flagged but agreed.** Rewind's cost wording reads oddly, but both transcriptions match and
nothing depends on it, so it is not on the list.

**Other open points, not acted on:** whether Move or Discard Me can pay Shark and Zipped Lip; how
Tiny Home and Seventh Seal interact with percentage bonuses; how fast a time trap grows; the fixed
bonus's Small value.

---

## 8. Deck building

The pack is sold as a deck-customising kit and publishes **no mixing procedure**.

This tool's assumption is the full pool: all 80 playable expansion cards on top of the 100-card
base deck, with one unit version of each twin.

| | Cards | Curses | Curse share |
|---|---|---|---|
| Base deck | 100 | 24 | 24% |
| Full pool | 180 | 74 | 41% |
| The rulebook's suggested mix | | | 25% |

The suggested mix is `HIDING.md`'s *Customizing Your Deck*: about half time bonuses, a quarter
powerups and a quarter curses, adjustable to taste. The base deck's per-type counts (55 time
bonuses, 21 powerups, 24 curses) are community counts; only the 24 is asserted against this repo's
own catalogue.

One community practice builds about 100 cards from both boxes at that ratio, counting time traps
as time cards and Nothing as powerups. That is practice, not rule, and this tool does not bucket
either type (interpretation `vol1_full_pool`).

---

## 9. House rules the pack adds or changes

In priority order. `remove_curses` picks up expansion removals with no change of its own.

| Priority | Id | Kind | Says | Basis |
|---|---|---|---|---|
| 46 | `no_spending_toggle` | Reworded | Adds the pack's spending curses to the one switch | Our call |
| 47 | `vol1_two_seekers` | New | Set four curses aside with one seeker | Our call |
| 48 | `vol1_deck_mix` | New | Agree how to build the deck: the full pool or a trim toward the rulebook's mix, and one version of each twin | Our call |
| 49 | `vol1_unsettled_cards` | New | Settle the unclear cards before shuffling: three on Medium and Large, two on Small | Our call |
| 61 | `hand_limit` | Reworded | Starts at 6, names both Expand powerups, quotes no maximum | Our call when on; From the rules when off |
| 63 | `vol1_percent_bonuses` | New | Score percentage bonuses at the end, on hiding time alone | From the rules |
| 65 | `vol1_time_traps` | New | Place time traps only on hiding-zone stations | From the rules |

The two *From the rules* rows keep that basis because their leads and chips are the official rule.
The community-sourced counts sit in the text only, labelled as players' counts, so the chip does
not vouch for them.

Every off-run house rule is literally unchanged.

**Interpretation rows.** Nine, and no id equals a house-rule id: `vol1_sources`,
`vol1_tiers_are_our_call`, `vol1_distance_gates`, `vol1_counts_warn_only`, `vol1_spending_curses`,
`vol1_two_seekers_reading`, `vol1_unsettled_costs`, `vol1_full_pool`, `vol1_trap_details`.

---

## 10. Where it lives in the code, and its tests

| File | What |
|---|---|
| `rules/catalogue.js` | `EXPANSION_CURSES`, `EXPANSION_DISTANCE_GATES`, `VOL1_GATE_RARE_SHARE`, `EXPANSION_DECK`, `EXPANSION_INTERPRETATIONS`. Pure frozen data; base `CURSES` and `INTERPRETATIONS` untouched |
| `rules/audit.js` | `auditExpansionCurses` and its tables. `auditCurses` unchanged |
| `osm/geodata.js` | The gated `EXPANSION_*` predicate tables: six rows merged into `geo.curseCounts` only when on |
| `rules/score.js` | The on-only house rules; `CURSE_NAME` over both lists; `--expansion-vol1` in `argv` |
| `worker.js` | The separately guarded call, after the base audit; a throw degrades `expansion_audit_failed` |
| `lib/core.js` | The `expansion_audit_failed` entry in `DEGRADE_KIND` |
| `render/deck.js` | The on-only §08 and §09 copy, the pack filter, `renderExpansionRerun` |
| `app.js` | The option, the re-run handoff, the run-history chips |
| `render/strategy.js` | The guide's deck tip, hub tip, method row and footer credit |
| `render/verdict.js` | The hero chip and the link targets of the pack's house rules |
| `render/map.js` | The glance tile chip |
| `index.html`, `styles.css` | The landing switch `#opt-expansion` and its hint |

| Harness | Checks |
|---|---|
| `node tools/test-expansion.mjs` | Network-free. The catalogue invariants; the distance gate on synthetic metrics and boxes, including "no box, so warn"; a zero warns and never removes on the six count rows; a Small run does not flag Express Route; the house rules when the expansion audit failed and only the base rows are listed (`worker.js`'s guard around the audit is not itself run by a test) |
| `node tools/osm-world/test-pipeline.mjs` | `collectGeodata` with the flag on and off: the six merged counts and the provenance row |
| `node tools/smoke.mjs`, the `EXPANSION:` line (`--no-expansion` skips it) | Off equals the main run byte for byte; on adds exactly 50 rows after 24 unchanged ones and moves no score. Shape assertions, **not** among the 19 golden numbers |

With no OpenStreetMap layer, 6 of the 50 expansion curses lose their count. The four gates still
decide, from the map's width and the border box.

---

## 11. Copyright and convention

Nothing here quotes a card. The card faces are the publisher's, no official source prints them,
and a tool that audits a deck does not need them: it needs the one deciding condition per card,
which is a fact and is stated here in this tool's own words. The same rule binds the code:
`removalRule` and `test` are this tool's wording, and no field holds card text.

One exclusion is specific. The Okaihau Express curse involves a song, and its words appear on the
official reference page. They are not embedded, quoted or paraphrased anywhere in this repo: not in
code, comments, copy or docs. The row says nothing about it at all, which is the surest way to keep
it out.
