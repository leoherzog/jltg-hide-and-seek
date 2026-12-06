#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pyogrio>=0.13", "shapely>=2.1"]
# ///
"""
tools/osm-world/make-test-world.py — a miniature world file set, for end-to-end tests.

`make-fixture.py` proves `osm/flatgeobuf.js` can read a FlatGeobuf. This proves the
whole geo layer works: it writes a complete, manifest-described world directory (a few
category layers, the admin layer, the curse layers and the density grid) small enough
to serve locally and run `collectGeodata` against for real. That matters because
`worker.js` catches everything from that call and degrades to `emptyGeoData`, so a
hard crash inside it looks exactly like an unreachable origin.

    uv run tools/osm-world/make-test-world.py /tmp/world
    node tools/osm-world/test-pipeline.mjs /tmp/world

THE WORLD MIRRORS WHAT build.py PRODUCES (DESIGN.md Phase 0 + Phase 1):

  * layers carry ONLY the runtime columns (R5);
  * the curse layers are 2-point bbox-diagonal linestrings with no properties (R1);
  * `green`, `green_recreation_ground` and `animal_delta` satisfy the partition
    identity the client reconstructs the habitat count from (R2);
  * the density grid omits zero-valued counts per cell (R4);
  * `pitch`, `coastline`, `curse_cairn_terrain`, `animal_delta` and the four Expansion
    Pack Vol. 1 count-only layers (`curse_fruit_source`, `curse_historic_structure`,
    `curse_post_office`, `curse_retail_shop`) are built from an embedded OSM XML fixture
    THROUGH build.py's real per-layer pipeline, so the double-emit fix, the diagonal
    pass, the absent-column `where` guard, the per-layer geometry classes and the
    per-layer `extra_tags` scoping run on the actual code. This needs the `osmium` and
    `ogr2ogr` binaries;
  * the `grocery` and `shop` categories are hand-written over the same fixture shops,
    so the Vol. 1 fallbacks (Pomologist on groceries, Bargain Hunter on every shop) can
    be checked against a world that lacks the Vol. 1 layers.

Geometry is placed around Grand Rapids, MI so the numbers are recognisable next to the
reference figures quoted in osm/geodata.js.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import shapely
from pyogrio.raw import write

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import build  # noqa: E402 — build.py, the real pipeline; stdlib-only at import time

# One pinned column set: exactly the runtime columns the real build ships after R5
# (`runtime_columns` in categories.json). leisure, amenity, landuse and friends exist
# only inside the build's `where` clauses.
COLUMNS = [
    "osm_type", "osm_id", "name", "name:en", "natural", "cuisine", "access", "foot",
    "entry", "opening_hours", "admin_level", "ISO3166-1", "ISO3166-1:alpha2",
    "ISO3166-2",
]

# key -> list of (osm_id, {column: value}, wkt). Props may name columns outside
# COLUMNS for documentation; only COLUMNS are written, exactly as R5 would.
LAYERS: dict[str, list] = {
    "park": [
        ("w101", {"name": "Ah-Nab-Awen Park"},
         "POLYGON ((-85.6790 42.9720, -85.6740 42.9720, -85.6740 42.9680, "
         "-85.6790 42.9680, -85.6790 42.9720))"),
        ("w102", {"name": "Riverside Park"},
         "POLYGON ((-85.6720 42.9760, -85.6670 42.9760, -85.6670 42.9720, "
         "-85.6720 42.9720, -85.6720 42.9760))"),
        # A node of the same category inside w101 — must be deduped away by featuresToPois.
        ("n103", {"name": "Ah-Nab-Awen Park"},
         "POINT (-85.6765 42.9700)"),
    ],
    "water": [
        # `natural` stays a runtime column because synthCoastline reads it off water
        # features (osm/geodata.js); polygonal water only.
        ("w201", {"name": "Grand River", "natural": "water"},
         "POLYGON ((-85.6800 42.9600, -85.6700 42.9620, -85.6700 42.9600, "
         "-85.6800 42.9580, -85.6800 42.9600))"),
        # CROSSES the map without a vertex inside it: both endpoints sit outside the
        # test bbox on opposite corners, so a vertex-only containment test drops it
        # while the R-tree still counts it. Real instance: way 626208834 (Noordertocht).
        ("w203", {"name": "Crossing Canal", "natural": "water"},
         "LINESTRING (-85.7000 42.9500, -85.6500 42.9900)"),
    ],
    "restaurant": [
        # `cuisine` is read off individual features by cuisineDetail, which is why
        # restaurant stays a feature layer.
        ("n301", {"name": "Osteria", "cuisine": "italian"},
         "POINT (-85.6700 42.9650)"),
        ("n302", {"name": "Taqueria", "cuisine": "mexican"},
         "POINT (-85.6690 42.9655)"),
        ("n303", {"name": "Diner"},
         "POINT (-85.6680 42.9660)"),
    ],
    "bench": [
        ("n401", {}, "POINT (-85.6750 42.9690)"),
        ("n402", {"access": "private"}, "POINT (-85.6745 42.9695)"),
    ],
    "library": [
        ("n501", {"name": "Main Library", "opening_hours": "24/7"},
         "POINT (-85.6710 42.9670)"),
    ],
    # The fallback categories for Pomologist and Bargain Hunter, over the SAME shops
    # PIPELINE_OSM_HEAD carries (n7201-n7207), so a world without the Vol. 1 layers
    # answers from them: grocery is supermarket|greengrocer|convenience (the corner shop
    # and the post partner too), shop is every shop=* node, services and vacant ones
    # included.
    "grocery": [
        ("n7201", {"name": "Test Supermarket"}, "POINT (-85.6640 42.9700)"),
        ("n7202", {"name": "Test Greengrocer"}, "POINT (-85.6640 42.9705)"),
        ("n7204", {"name": "Test Corner Shop"}, "POINT (-85.6640 42.9715)"),
        ("n7207", {"name": "Test Post Partner"}, "POINT (-85.6640 42.9730)"),
    ],
    "shop": [
        ("n7201", {"name": "Test Supermarket"}, "POINT (-85.6640 42.9700)"),
        ("n7202", {"name": "Test Greengrocer"}, "POINT (-85.6640 42.9705)"),
        ("n7204", {"name": "Test Corner Shop"}, "POINT (-85.6640 42.9715)"),
        ("n7205", {"name": "Test Barber"}, "POINT (-85.6640 42.9720)"),
        ("n7206", {}, "POINT (-85.6640 42.9725)"),
        ("n7207", {"name": "Test Post Partner"}, "POINT (-85.6640 42.9730)"),
    ],
    # The positive term of the R2 partition identity, and a real category. landuse
    # (forest, grass, recreation_ground) is build-only and does not ship.
    "green": [
        ("w801", {"name": "Test Forest"},
         "POLYGON ((-85.6840 42.9560, -85.6820 42.9560, -85.6820 42.9580, "
         "-85.6840 42.9580, -85.6840 42.9560))"),
        ("w802", {"name": "Test Grass"},
         "POLYGON ((-85.6840 42.9590, -85.6820 42.9590, -85.6820 42.9610, "
         "-85.6840 42.9610, -85.6840 42.9590))"),
        ("w803", {"name": "Test Rec Ground"},
         "POLYGON ((-85.6840 42.9620, -85.6820 42.9620, -85.6820 42.9640, "
         "-85.6840 42.9640, -85.6840 42.9620))"),
    ],
    # An EMPTY layer is a real case; the reader must handle featuresCount == 0.
    "foreign_consulate": [],
    # admin_level 2 carries ISO3166-1 (country), level 4 carries ISO3166-2 (principal
    # subdivision); that anchors the ordinal ladder.
    "admin": [
        ("r901", {"name": "United States of America",
                  "admin_level": "2", "ISO3166-1": "US"},
         "POLYGON ((-86.0 42.5, -85.0 42.5, -85.0 43.5, -86.0 43.5, -86.0 42.5))"),
        ("r902", {"name": "Michigan",
                  "admin_level": "4", "ISO3166-2": "US-MI"},
         "POLYGON ((-86.0 42.5, -85.0 42.5, -85.0 43.5, -86.0 43.5, -86.0 42.5))"),
        ("r903", {"name": "Kent County", "admin_level": "6"},
         "POLYGON ((-85.9 42.8, -85.4 42.8, -85.4 43.2, -85.9 43.2, -85.9 42.8))"),
        ("r904", {"name": "Grand Rapids", "admin_level": "8"},
         "POLYGON ((-85.72 42.94, -85.60 42.94, -85.60 43.00, -85.72 43.00, "
         "-85.72 42.94))"),
        # THE BBOX-SUPERSET TRAP, Canada's real shape problem in miniature: its bbox
        # (lat 41.7-83.1, lon -141..-52) CONTAINS Grand Rapids, so the R-tree returns
        # it for a Michigan map. This triangle's bbox likewise covers the map while the
        # polygon comes nowhere near it. If `worldAdminAreas` stops filtering by real
        # geometry, 'Canada' wins the country vote on name order and the page silently
        # renders in kilometres and claims an international border 250 km from one.
        ("r905", {"name": "Canada",
                  "admin_level": "2", "ISO3166-1": "CA"},
         "POLYGON ((-141.0 84.0, -52.0 84.0, -141.0 41.0, -141.0 84.0))"),
    ],
}

# ── the count-only layers (DESIGN.md Phase 1 R1/R2) ────────────────────────────
#
# The real build ships one 2-point (minX,minY)→(maxX,maxY) linestring per feature, NO
# properties. The source geometry below is only what the envelope is computed FROM;
# a diagonal has exactly its source's envelope, so every `worldCount` is unchanged.
#
# curse_water is a proper SUPERSET of the water category ("marked" vs "named", 8:1 on
# a real map): w202 is marked but unnamed.
DIAGONAL_LAYERS: dict[str, list[str]] = {
    "curse_water": [
        LAYERS["water"][0][2],                       # w201 Grand River polygon
        "POLYGON ((-85.6650 42.9600, -85.6600 42.9600, -85.6600 42.9560, "
        "-85.6650 42.9560, -85.6650 42.9600))",      # w202 unnamed pond
        LAYERS["water"][1][2],                       # w203 Crossing Canal
    ],
    "curse_travel_agent_stop": [
        LAYERS["park"][0][2],                        # w101 Ah-Nab-Awen Park
    ],
    # R2 partition terms. The identity the client reconstructs the habitat count from:
    #   count(habitat) == count(green) − count(green_recreation_ground)
    #                     + count(animal_delta)
    # green_recreation_ground = green's recreation_ground members  = {w803}
    # animal_delta            = leisure(park,nature_reserve) ∪ named water,
    #                           minus green's landuse-4-set members
    #                         = {w101, w102, w201, w203}
    # so over the test bbox: 3 − 1 + 4 = 6 == |{w101,w102,w801,w802,w201,w203}|.
    #
    # `animal_delta` is NOT here: it is built through build.py (ANIMAL_DELTA_SOURCE)
    # over the same four features, so the identity above is unchanged.
    "green_recreation_ground": [
        LAYERS["green"][2][2],                       # w803
    ],
}

# ── the layers built through build.py's REAL pipeline ────────────────────────
#
# An OSM XML fixture with the cases DESIGN.md Phase 0 exists for:
#   w7101  a CLOSED way (leisure=pitch)      — must export exactly ONCE (the old
#                                              all-types export wrote it twice); its
#                                              ring also carries the two scoping
#                                              probes as collinear vertices, so its
#                                              envelope, area and count are unchanged;
#   w7102  an UNCLOSED way with an area tag  — a mapping error, dropped by the
#                                              point,polygon geometry class;
#   w7103  a closed coastline way (island)   — the mixed-layer case: linestring must
#                                              stay in the export, so the polygon
#                                              survives via the dedup pass instead;
#   w7104  an open coastline way             — the reason linestring must stay;
#   w7105  a closed natural=wood way         — diagonalized (R1) and id-deduped;
#   n7018  a natural=beach node              — a DEGENERATE diagonal (point envelope).
#
# `animal_delta` is built here too, for THE ABSENT-COLUMN CASE: its `where` reads
# `landuse` only to exclude what `green` counted, but nothing in its tags-filter cut
# carries `landuse`, so `osmium export` never writes the column and `ogr2ogr` rejects
# the attribute filter; under `-skipfailures` that is exit 0 with every feature copied
# UNFILTERED. This is the regression test for `build.rewrite_where`: if the fold breaks,
# the diagonal count stops being 4 and `test-pipeline.mjs` fails on the R2 identity.
#
# The four Expansion Pack Vol. 1 count-only layers, over the shops, post offices and
# historic objects n7201-n7212 and w7301 (all inside the test bbox):
#   curse_fruit_source        3   n7201 supermarket, n7202 greengrocer, n7203 marketplace
#                                 (n7204 convenience and n7207 left out);
#   curse_retail_shop         4   n7201, n7202, n7204, n7207 (n7205 hairdresser and
#                                 n7206 vacant left out);
#   curse_post_office         2   n7207 post_partner on a shop, n7208 amenity=post_office
#                                 (n7209 post_depot and probe 3000000002 left out);
#   curse_historic_structure  4   n7210 wayside_cross, n7212 memorial, w7301 castle ONCE
#                                 (a closed way, deduped), probe 3000000001 boundary_stone
#                                 (n7211 archaeological_site left out).
# A missing scoped key would fold its layer's `where` to None and `build_pipeline_layers`
# raises "produced no output".
#
# THE SCOPING PROBES. Node 3000000001 carries ONLY historic=boundary_stone and node
# 3000000002 ONLY post_office=post_depot; both are collinear vertices of the pitch way
# w7101, so pitch's cut pulls them in as references. With `historic` and `post_office`
# scoped to their own layers (`extra_tags`), osmium finds no listed tag on either and
# exports neither into pitch's stream. Were either key global, its probe would become a
# record there and its id above 2^31 - 1 would widen pitch's `osm_id` column from
# FlatGeobuf INT to LONG: test-pipeline.mjs asserts INT.
PIPELINE_KEYS = ("pitch", "coastline", "curse_cairn_terrain", "animal_delta",
                 "curse_fruit_source", "curse_historic_structure", "curse_post_office",
                 "curse_retail_shop")

# Generated into the fixture from the SAME WKT the hand-written layers use, so the
# envelopes cannot drift. Tags are build-only (`leisure`, `natural`, `name`); no `landuse`.
#
# w204 is the DETECTOR: unnamed water, rejected by the selector but kept by an
# unfiltered pass, and 5 diagonals break the R2 identity in test-pipeline.mjs.
ANIMAL_DELTA_SOURCE = [
    ("w101", {"leisure": "park", "name": "Ah-Nab-Awen Park"}, LAYERS["park"][0][2]),
    ("w102", {"leisure": "park", "name": "Riverside Park"}, LAYERS["park"][1][2]),
    ("w201", {"natural": "water", "name": "Grand River"}, LAYERS["water"][0][2]),
    ("w203", {"natural": "water", "name": "Crossing Canal"}, LAYERS["water"][1][2]),
    ("w204", {"natural": "water"},
     "POLYGON ((-85.6630 42.9700, -85.6610 42.9700, -85.6610 42.9720, "
     "-85.6630 42.9720, -85.6630 42.9700))"),
]

PIPELINE_OSM_HEAD = """<?xml version='1.0' encoding='UTF-8'?>
<osm version="0.6" generator="make-test-world">
  <node id="7001" lat="42.9560" lon="-85.6660"/>
  <node id="7002" lat="42.9560" lon="-85.6640"/>
  <node id="7003" lat="42.9580" lon="-85.6640"/>
  <node id="7004" lat="42.9580" lon="-85.6660"/>
  <node id="7005" lat="42.9590" lon="-85.6650">
    <tag k="leisure" v="pitch"/>
  </node>
  <node id="7006" lat="42.9600" lon="-85.6700"/>
  <node id="7007" lat="42.9610" lon="-85.6690"/>
  <node id="7008" lat="42.9700" lon="-85.6800"/>
  <node id="7009" lat="42.9700" lon="-85.6780"/>
  <node id="7010" lat="42.9720" lon="-85.6780"/>
  <node id="7011" lat="42.9720" lon="-85.6800"/>
  <node id="7012" lat="42.9740" lon="-85.6820"/>
  <node id="7013" lat="42.9760" lon="-85.6800"/>
  <node id="7014" lat="42.9560" lon="-85.6750"/>
  <node id="7015" lat="42.9560" lon="-85.6730"/>
  <node id="7016" lat="42.9580" lon="-85.6730"/>
  <node id="7017" lat="42.9580" lon="-85.6750"/>
  <node id="7018" lat="42.9565" lon="-85.6710">
    <tag k="natural" v="beach"/>
  </node>
  <node id="7201" lat="42.9700" lon="-85.6640">
    <tag k="shop" v="supermarket"/>
  </node>
  <node id="7202" lat="42.9705" lon="-85.6640">
    <tag k="shop" v="greengrocer"/>
  </node>
  <node id="7203" lat="42.9710" lon="-85.6640">
    <tag k="amenity" v="marketplace"/>
  </node>
  <node id="7204" lat="42.9715" lon="-85.6640">
    <tag k="shop" v="convenience"/>
  </node>
  <node id="7205" lat="42.9720" lon="-85.6640">
    <tag k="shop" v="hairdresser"/>
  </node>
  <node id="7206" lat="42.9725" lon="-85.6640">
    <tag k="shop" v="vacant"/>
  </node>
  <node id="7207" lat="42.9730" lon="-85.6640">
    <tag k="shop" v="convenience"/>
    <tag k="post_office" v="post_partner"/>
  </node>
  <node id="7208" lat="42.9735" lon="-85.6640">
    <tag k="amenity" v="post_office"/>
  </node>
  <node id="7209" lat="42.9740" lon="-85.6640">
    <tag k="amenity" v="post_depot"/>
  </node>
  <node id="7210" lat="42.9745" lon="-85.6640">
    <tag k="historic" v="wayside_cross"/>
  </node>
  <node id="7211" lat="42.9750" lon="-85.6640">
    <tag k="historic" v="archaeological_site"/>
  </node>
  <node id="7212" lat="42.9755" lon="-85.6640">
    <tag k="historic" v="memorial"/>
    <tag k="memorial" v="plaque"/>
  </node>
  <node id="7311" lat="42.9620" lon="-85.6700"/>
  <node id="7312" lat="42.9620" lon="-85.6690"/>
  <node id="7313" lat="42.9630" lon="-85.6690"/>
  <node id="7314" lat="42.9630" lon="-85.6700"/>
  <node id="3000000001" lat="42.9560" lon="-85.6650">
    <tag k="historic" v="boundary_stone"/>
  </node>
  <node id="3000000002" lat="42.9570" lon="-85.6640">
    <tag k="post_office" v="post_depot"/>
  </node>
  <way id="7101">
    <nd ref="7001"/><nd ref="3000000001"/><nd ref="7002"/><nd ref="3000000002"/><nd ref="7003"/><nd ref="7004"/><nd ref="7001"/>
    <tag k="leisure" v="pitch"/>
    <tag k="name" v="Closed Pitch"/>
  </way>
  <way id="7102">
    <nd ref="7006"/><nd ref="7007"/>
    <tag k="leisure" v="pitch"/>
    <tag k="name" v="Unclosed Pitch"/>
  </way>
  <way id="7103">
    <nd ref="7008"/><nd ref="7009"/><nd ref="7010"/><nd ref="7011"/><nd ref="7008"/>
    <tag k="natural" v="coastline"/>
  </way>
  <way id="7104">
    <nd ref="7012"/><nd ref="7013"/>
    <tag k="natural" v="coastline"/>
  </way>
  <way id="7105">
    <nd ref="7014"/><nd ref="7015"/><nd ref="7016"/><nd ref="7017"/><nd ref="7014"/>
    <tag k="natural" v="wood"/>
  </way>
  <way id="7301">
    <nd ref="7311"/><nd ref="7312"/><nd ref="7313"/><nd ref="7314"/><nd ref="7311"/>
    <tag k="historic" v="castle"/>
    <tag k="building" v="yes"/>
  </way>
"""


def ways_as_osm_xml(rows: list, first_node_id: int = 8001) -> str:
    """
    WKT LINESTRING/POLYGON rows → OSM XML `<node>`/`<way>` elements.

    Generated so a fixture way and the layer it mirrors cannot drift. A polygon's
    closing coordinate reuses the first node, which is what closes the way for osmium.
    """
    node_id = first_node_id
    nodes: list[str] = []
    ways: list[str] = []
    for osm_id, tags, wkt in rows:
        geometry = shapely.from_wkt(wkt)
        coords = list(geometry.exterior.coords if geometry.geom_type == "Polygon"
                      else geometry.coords)
        closed = coords[0] == coords[-1]
        if closed:
            coords = coords[:-1]
        refs = []
        for lon, lat in coords:
            nodes.append(f'  <node id="{node_id}" lat="{lat:.7f}" lon="{lon:.7f}"/>')
            refs.append(node_id)
            node_id += 1
        if closed:
            refs.append(refs[0])
        body = "".join(f'<nd ref="{ref}"/>' for ref in refs)
        tag_xml = "".join(f'\n    <tag k="{k}" v="{v}"/>' for k, v in tags.items())
        ways.append(f'  <way id="{int(osm_id[1:])}">\n    {body}{tag_xml}\n  </way>')
    return "\n".join(nodes + ways) + "\n"


PIPELINE_OSM = PIPELINE_OSM_HEAD + ways_as_osm_xml(ANIMAL_DELTA_SOURCE) + "</osm>\n"

# The density grid: one point per populated cell, an integer column per category, with
# zero-valued counts OMITTED per cell (R4) as stage_density writes them.
DENSITY_KEYS = ["building", "street", "car_street", "footpath", "bridge", "tree"]
DENSITY_CELLS = [
    (-85.675, 42.965, [120, 14, 11, 6, 1, 40]),
    (-85.673, 42.967, [98, 12, 9, 5, 0, 33]),    # bridge 0 → column absent in this cell
    (-85.671, 42.969, [140, 16, 13, 7, 2, 51]),
    (-85.669, 42.971, [87, 10, 8, 4, 0, 28]),
    # Far outside the test bbox — must NOT be counted.
    (-85.900, 43.400, [999, 99, 99, 99, 9, 999]),
]

CELL_DEG = 0.002


def write_layer(out: Path, key: str, rows: list) -> Path:
    path = out / f"{key}.fgb"
    geometry = np.array(
        [shapely.to_wkb(shapely.from_wkt(wkt)) for _, _, wkt in rows], dtype=object,
    )
    kinds = {"n": "node", "w": "way", "r": "relation"}

    def column(col):
        if col == "osm_type":
            return np.array([kinds[oid[0]] for oid, _, _ in rows], dtype=object)
        if col == "osm_id":
            return np.array([int(oid[1:]) for oid, _, _ in rows], dtype=np.int64)
        return np.array([props.get(col) for _, props, _ in rows], dtype=object)

    field_data = [column(col) for col in COLUMNS]
    write(
        str(path), geometry=geometry, field_data=field_data,
        fields=np.array(COLUMNS, dtype=object),
        driver="FlatGeobuf", geometry_type="Unknown", crs="EPSG:4326",
        layer=key, SPATIAL_INDEX="YES",
    )
    return path


def ogr2ogr_fgb(dst: Path, src: Path, layer: str, nlt: str) -> None:
    subprocess.run([
        "ogr2ogr", "-f", "FlatGeobuf", str(dst), str(src),
        "-nln", layer, "-lco", "SPATIAL_INDEX=YES", "-nlt", nlt,
    ], check=True)


def write_diagonal_layer(out: Path, key: str, wkts: list[str], tmp: Path) -> Path:
    """R1's shape, from the source geometry's bounds: diagonal, no properties."""
    grid = tmp / f"{key}.geojsonl"
    with grid.open("w", encoding="utf-8") as dst:
        for wkt in wkts:
            min_x, min_y, max_x, max_y = shapely.from_wkt(wkt).bounds
            dst.write(json.dumps({
                "type": "Feature",
                "geometry": {"type": "LineString",
                             "coordinates": [[min_x, min_y], [max_x, max_y]]},
                "properties": {},
            }, separators=(",", ":")) + "\n")
    path = out / f"{key}.fgb"
    ogr2ogr_fgb(path, grid, key, "LINESTRING")
    return path


def write_density(out: Path, tmp: Path) -> Path:
    grid = tmp / "density.geojsonl"
    with grid.open("w", encoding="utf-8") as dst:
        for lon, lat, counts in DENSITY_CELLS:
            dst.write(json.dumps({
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [lon, lat]},
                # R4: zeros omitted, mirroring stage_density.
                "properties": {k: c for k, c in zip(DENSITY_KEYS, counts) if c != 0},
            }, separators=(",", ":")) + "\n")
    path = out / "density.fgb"
    ogr2ogr_fgb(path, grid, "density", "POINT")
    return path


def build_pipeline_layers(out: Path, tmp: Path) -> dict[str, Path]:
    """PIPELINE_KEYS from the XML fixture, through build.py's real per-layer chain."""
    source = tmp / "fixture.osm"
    source.write_text(PIPELINE_OSM, encoding="utf-8")
    work = tmp / "work"
    work.mkdir(exist_ok=True)
    table = build.load_table(build.TABLE_PATH)
    by_key = {layer.key: layer for layer in table.feature_layers}
    built: dict[str, Path] = {}
    for key in PIPELINE_KEYS:
        fgb = build.build_layer(source, by_key[key], work, out, table, force=True)
        if fgb is None:
            raise SystemExit(f"pipeline layer {key} produced no output")
        built[key] = fgb
    return built


def main() -> int:
    missing = [b for b in ("osmium", "ogr2ogr", "ogrinfo") if shutil.which(b) is None]
    if missing:
        raise SystemExit(
            f"make-test-world needs {', '.join(missing)} on PATH — the same binaries "
            f"the real build uses (osmium-tool and gdal packages). {len(PIPELINE_KEYS)} "
            "test layers are built through build.py's actual pipeline, not imitated.")

    out = Path(sys.argv[1] if len(sys.argv) > 1 else "build/test-world")
    out.mkdir(parents=True, exist_ok=True)

    built: dict[str, Path] = {}
    counts: dict[str, int] = {}
    with tempfile.TemporaryDirectory() as tmpname:
        tmp = Path(tmpname)
        for key, rows in LAYERS.items():
            built[key] = write_layer(out, key, rows)
            counts[key] = len(rows)
        for key, wkts in DIAGONAL_LAYERS.items():
            built[key] = write_diagonal_layer(out, key, wkts, tmp)
            counts[key] = len(wkts)
        for key, path in build_pipeline_layers(out, tmp).items():
            built[key] = path
            counts[key] = build.feature_count(path)
        built["density"] = write_density(out, tmp)
        counts["density"] = len(DENSITY_CELLS)

    manifest = {
        "version": 1,
        "cell_deg": CELL_DEG,
        "planet_timestamp": "2026-07-01T00:00:00Z",
        "layers": {
            key: {
                "path": path.name,
                "bytes": path.stat().st_size,
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "features": counts[key],
            }
            for key, path in sorted(built.items())
        },
    }
    # BOTH legal shapes of "present and empty" are in this world: `foreign_consulate`
    # ships a real zero-feature .fgb (build.py's shape); `mountain` is merge.py's
    # PATH-LESS `{"features": 0}` entry. The client must answer 0 / [] for either and
    # never build a reader for the path-less one (`baseUrl + '/' + info.path` would be
    # '<base>/undefined'). `mountain` is a real category (reference count 0 around
    # Grand Rapids), so collectGeodata's path is exercised, not just worldCount.
    manifest["layers"]["mountain"] = {"features": 0}
    (out / "manifest.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    total = sum(p.stat().st_size for p in built.values())
    print(f"wrote {len(built)} layers + manifest.json to {out} ({total} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
