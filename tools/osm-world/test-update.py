#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["osmium>=4.3", "boto3>=1.43", "shapely>=2.0"]
# ///
"""
tools/osm-world/test-update.py — build.py/merge.py internals no other harness can reach.

    uv run tools/osm-world/test-update.py

Twelve checks on code that runs mid-way through an eight-hour job where a wrong answer
is invisible: the replication-diff loop (stage 0b), the `where` rewriter, the
per-layer geometry classes, the per-layer `extra_tags` scoping (the global tag list and
every other layer's export config stay HEAD's bytes), `export_layer`'s wiring of that
config into `osmium export` (osmium stubbed), the density `--clip-region` rule
and its cache, the stage-1 filter-union cache, the shard `table_layers` stamp and
ci/merge-plan.py's refusal of stale shards, build-transit.py's relation assembly,
merge.py's shard discovery, merge.py's manifest rules, and cover.py's fine membership.

The updater is a stub with scripted exit codes and progress, because the real
`pyosmium-up-to-date` pulls days of diffs and the part that can be wrong is
`stage_update_planet`'s control flow. Its exit status 1 is ambiguous: it means both
"stopped at --size, more to do" and "could not resolve". Looping blindly on 1 would
re-download gigabytes against a failing server, so the loop watches the file's
replication timestamp and stops when a pass fails to advance it (scenario B).
"""

from __future__ import annotations

import contextlib
import copy
import dataclasses
import hashlib
import importlib.util
import io
import json
import os
import re
import stat
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent

# The global tag lists as they stood at a32256f, pinned literally: the Expansion Pack
# Vol. 1 curse layers must reach `historic` and `post_office` through their own
# `extra_tags`, never by widening these (see `_extra_tags_comment` in categories.json).
HEAD_INCLUDE_TAGS = (
    "ISO3166-1", "ISO3166-1:alpha2", "ISO3166-2", "access", "admin_level", "advertising",
    "aeroway", "amenity", "boundary", "bridge", "building", "consulate", "cuisine",
    "diplomatic", "entry", "foot", "golf", "highspeed", "highway", "iata", "landuse",
    "leisure", "maxspeed", "motor_vehicle", "name", "name:en", "natural", "office",
    "opening_hours", "public_transport", "railway", "service", "shop", "tourism", "water",
    "waterway",
)
HEAD_RUNTIME_COLUMNS = (
    "osm_type", "osm_id", "name", "name:en", "natural", "cuisine", "access", "foot",
    "entry", "opening_hours", "admin_level", "ISO3166-1", "ISO3166-1:alpha2", "ISO3166-2",
)
# The four Expansion Pack Vol. 1 count-only layers, and the two that carry a scoped key.
VOL1_LAYER_KEYS = ("curse_fruit_source", "curse_historic_structure", "curse_post_office",
                   "curse_retail_shop")
VOL1_EXTRA_TAGS = {"curse_historic_structure": ("historic",),
                   "curse_post_office": ("post_office",)}
IDENTITY = ["osm_type", "osm_id"]

STUB = '''#!/usr/bin/env python3
"""Stands in for pyosmium-up-to-date. Consumes one scripted step per invocation."""
import os, sys, json, pathlib
plan = pathlib.Path(os.environ["STUB_PLAN"])
state = json.loads(plan.read_text())
calls = state["calls"]
step = state["steps"][min(calls, len(state["steps"]) - 1)]
state["calls"] = calls + 1
if step["ts"] is not None:
    pathlib.Path(os.environ["STUB_TS"]).write_text(step["ts"])
plan.write_text(json.dumps(state))
sys.exit(step["rc"])
'''


def load_module(name: str):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def load_build():
    return load_module("build")


def check_where_rewriter(build, failures: list[str]) -> None:
    """
    `rewrite_where`: the guard that stops an absent column from killing a `where`.

    With `-skipfailures`, ogr2ogr rejects a filter naming a missing field while
    exiting 0 and copying every feature unfiltered. The rewriter substitutes NULL for
    absent columns and constant-folds. This pins the folds and, more importantly,
    that a clause with nothing to fold comes back byte-identical.
    """
    print("\n=== where-rewriter ===")
    table_raw = json.loads((HERE / "categories.json").read_text(encoding="utf-8"))
    # The GLOBAL columns: what every layer's export writes. A layer's own `extra_tags`
    # come on top for that layer only (`columns_of`).
    every_column = ["osm_type", "osm_id", *table_raw["include_tags"]]

    def columns_of(entry: dict) -> list[str]:
        return [*every_column, *entry.get("extra_tags", [])]

    animal_delta = next(e for e in table_raw["curse_layers"] if e["key"] == "animal_delta")
    golf = next(e for e in table_raw["categories"] if e["key"] == "golf_course")
    water = next(e for e in table_raw["categories"] if e["key"] == "water")
    curse = {e["key"]: e for e in table_raw["curse_layers"]}
    missing = [key for key in VOL1_LAYER_KEYS if key not in curse]
    if missing:
        failures.append(f"categories.json carries no curse layer {missing}: the Expansion "
                        "Pack Vol. 1 fold cases cannot run")
    post = curse.get("curse_post_office", {"where": ""})
    fruit = curse.get("curse_fruit_source", {"where": ""})
    retail = curse.get("curse_retail_shop", {"where": ""})
    historic = curse.get("curse_historic_structure", {"where": ""})

    cases = [
        # animal_delta with no landuse: that half folds away, the rest survives.
        ("animal_delta without landuse", animal_delta["where"],
         [c for c in every_column if c != "landuse"],
         "(leisure IN ('park', 'nature_reserve') OR (\"natural\" = 'water' "
         "AND name IS NOT NULL))"),
        # A trailing optional-exclusion clause folding to nothing at all.
        ("golf_course without golf", golf["where"],
         [c for c in every_column if c != "golf"],
         "leisure = 'golf_course' AND name IS NOT NULL"),
        # Both exclusion terms gone from one branch, the other branch untouched.
        ("water without water/leisure", water["where"],
         [c for c in every_column if c not in ("water", "leisure")],
         "(\"natural\" = 'water' AND name IS NOT NULL) OR "
         "(waterway IN ('river', 'canal') AND name IS NOT NULL)"),
        # The whole selector rests on the missing column: the layer is absent.
        ("green_recreation_ground without landuse", "landuse = 'recreation_ground'",
         ["osm_type", "osm_id"], None),
        ("advertising without advertising", "advertising IS NOT NULL",
         ["osm_type", "osm_id"], None),
        # IS NULL is the one predicate an absent column makes TRUE: drop, not invert.
        ("only IS NULL terms", "golf IS NULL AND (water IS NULL OR water <> 'pool')",
         ["osm_type", "osm_id"], ""),
    ]
    if not missing:
        cases += [
            # Expansion Pack Vol. 1. A shard whose cut carries no partner counter (no
            # `post_office` column) still counts its post offices, and the reverse.
            ("curse_post_office without post_office", post["where"],
             every_column, "amenity = 'post_office'"),
            ("curse_post_office without amenity", post["where"],
             [c for c in columns_of(post) if c != "amenity"],
             "post_office IN ('bureau', 'post_annex', 'post_partner')"),
            ("curse_fruit_source without amenity", fruit["where"],
             [c for c in columns_of(fruit) if c != "amenity"],
             "shop IN ('farm', 'greengrocer', 'supermarket')"),
            ("curse_fruit_source without shop", fruit["where"],
             [c for c in columns_of(fruit) if c != "shop"],
             "amenity = 'marketplace'"),
            # `shop NOT IN (...)` is one atom and `shop IS NOT NULL` folds false: no layer.
            ("curse_retail_shop without shop", retail["where"],
             [c for c in columns_of(retail) if c != "shop"], None),
            # What a global-only export (no scoped `historic`) would leave: nothing.
            ("curse_historic_structure over the global columns only", historic["where"],
             every_column, None),
        ]
    for name, clause, present, want in cases:
        got = build.rewrite_where(clause, present, key=name)
        if got != want:
            failures.append(f"rewrite_where {name}: expected {want!r}, got {got!r}")
        else:
            print(f"  ok  {name} -> {got!r}")

    # Every shipped `where` must survive a full-schema rewrite character for
    # character, over the columns ITS export writes: the global list plus the layer's own
    # `extra_tags`. No admin entry: categories.json carries none (admin is Overture's).
    layers = [*table_raw["categories"], *table_raw["curse_layers"],
              *table_raw["density"]["layers"]]
    for entry in layers:
        key = entry["key"]
        got = build.rewrite_where(entry["where"], columns_of(entry), key=key)
        if got != entry["where"]:
            failures.append(
                f"rewrite_where round-trip on {key}: {entry['where']!r} -> {got!r}")
    print(f"  ok  {len(layers)} build-table clauses round-trip unchanged")

    # Under a prefix NOT, SQL's UNKNOWN stops behaving like FALSE, so the fold is
    # unsound there and the build must stop rather than invert a clause.
    try:
        build.rewrite_where("NOT (landuse = 'forest')", ["osm_type"], key="synthetic")
    except SystemExit:
        print("  ok  a prefix NOT over an absent column refuses to fold")
    else:
        failures.append("rewrite_where: a prefix NOT over an absent column folded anyway")


def check_geometry_classes(build, failures: list[str]) -> None:
    """
    A `point,polygon` class silently drops every open way carrying the layer's tag.
    Every key below has a documented linear form, so its layer must keep `linestring`
    and dedup the closed-way duplicates instead (see the audit in categories.json).
    """
    print("\n=== geometry classes ===")
    table = build.load_table(build.TABLE_PATH)
    must_be_mixed = {"advertising", "platform", "coastline", "water",
                     "high_speed_rail", "rail_line"}
    for layer in table.feature_layers:
        if layer.key not in must_be_mixed:
            continue
        kinds = set(layer.geometry.split(","))
        if "linestring" not in kinds or not layer.dedup:
            failures.append(
                f"{layer.key} has a documented linear mapping and must be exported as "
                f"point,linestring,polygon with dedup, not {layer.geometry!r} "
                f"(dedup={layer.dedup})")
        else:
            print(f"  ok  {layer.key} keeps its linear form")


def head_export_config(include_tags) -> str:
    """`export_config`'s text exactly as a32256f wrote it, for a given tag list."""
    return json.dumps({
        "attributes": {"type": "osm_type", "id": "osm_id"},
        "include_tags": list(include_tags),
        "format_options": {"print_record_separator": False},
    }, indent=2, sort_keys=True) + "\n"


def check_extra_tags_scoping(build, merge, failures: list[str]) -> None:
    """
    `extra_tags`: the Expansion Pack Vol. 1 curse layers' extra keys reach osmium for
    their own export ONLY. osmium decides a feature is untagged AFTER include_tags
    filtering, so a key added to the global list would turn every object whose only
    listed tag is that key into a record in other layers' streams, where one id above
    2^31 - 1 widens `osm_id` to Integer64 and changes a FlatGeobuf that never reads the
    key. So: the global lists stay a32256f's, every other layer gets a32256f's export
    config bytes at a32256f's path, the malformed forms are refused, and no feature
    layer's `where` passes a feature on identity columns alone. Also the Vol. 1 value
    lists, which each live twice: the three allowlist layers' `filter` and `where` must
    name the same values key by key, and `curse_retail_shop` must be the `shop`
    category's filter and geometry with its `where` narrowed by AND. GDAL-free.
    """
    print("\n=== extra_tags scoping ===")
    table = build.load_table(build.TABLE_PATH)
    raw = json.loads(build.TABLE_PATH.read_text(encoding="utf-8"))
    extra = lambda layer: tuple(getattr(layer, "extra_tags", ()) or ())  # noqa: E731

    # (1) The global lists, pinned to a32256f's literal tuples.
    if tuple(table.include_tags) != HEAD_INCLUDE_TAGS:
        failures.append(
            "include_tags moved from a32256f's 36 keys: added "
            f"{sorted(set(table.include_tags) - set(HEAD_INCLUDE_TAGS))}, removed "
            f"{sorted(set(HEAD_INCLUDE_TAGS) - set(table.include_tags))}, or reordered — "
            "a global key changes the bytes of layers that never read it")
    else:
        print(f"  ok  include_tags is a32256f's {len(HEAD_INCLUDE_TAGS)} keys, in order")
    if tuple(table.runtime_columns) != HEAD_RUNTIME_COLUMNS:
        failures.append(f"runtime_columns moved from a32256f's 14: {table.runtime_columns}")
    else:
        print(f"  ok  runtime_columns is a32256f's {len(HEAD_RUNTIME_COLUMNS)} columns")
    leaked = [k for k in ("historic", "post_office")
              if k in table.include_tags or k in table.runtime_columns]
    if leaked:
        failures.append(f"{leaked} must be a layer's extra_tags, never a global column")
    else:
        print("  ok  historic and post_office are in neither global list")

    # (2) Exactly the two keyed layers carry extra_tags, and both are count-only.
    carrying = {layer.key: extra(layer) for layer in table.feature_layers if extra(layer)}
    carrying.update({f"density:{layer.key}": extra(layer)
                     for layer in table.density_layers if extra(layer)})
    if carrying != VOL1_EXTRA_TAGS:
        failures.append(f"extra_tags carried by {carrying}, expected exactly "
                        f"{VOL1_EXTRA_TAGS}")
    else:
        print(f"  ok  extra_tags on exactly {sorted(VOL1_EXTRA_TAGS)}")
    by_key = {layer.key: layer for layer in table.feature_layers}
    not_counted = [key for key in VOL1_EXTRA_TAGS
                   if key in by_key and not by_key[key].count_only]
    if not_counted:
        failures.append(f"{not_counted} carry extra_tags but are not count_only: the key "
                        "could ship as a property")
    else:
        print("  ok  both keyed layers are count_only (a count-only layer ships no property)")

    # (3) Export config: a32256f's bytes at a32256f's path for every other layer.
    head_text = head_export_config(HEAD_INCLUDE_TAGS)
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        want_path = tmp / "export-config.json"
        moved = []
        plain = [layer for layer in table.feature_layers if not extra(layer)]
        for layer in plain:
            path = build.export_config(tmp, table, layer)
            if Path(path) != want_path or Path(path).read_bytes() != head_text.encode("utf-8"):
                moved.append(layer.key)
        if moved:
            failures.append(f"export config differs from a32256f's for {moved} — a layer "
                            "that reads no scoped key must export exactly as before")
        else:
            print(f"  ok  {len(plain)} layers without extra_tags get a32256f's export "
                  "config bytes at its path")
        path = build.export_config(tmp, table)
        if Path(path) != want_path or Path(path).read_bytes() != head_text.encode("utf-8"):
            failures.append("export_config(work, table) with no layer is not a32256f's bytes")
        else:
            print("  ok  export_config with no layer is a32256f's bytes")
        for key, tags in VOL1_EXTRA_TAGS.items():
            if key not in by_key:
                continue
            path = build.export_config(tmp, table, by_key[key])
            want = head_export_config([*HEAD_INCLUDE_TAGS, *tags])
            if Path(path) != want_path or Path(path).read_text(encoding="utf-8") != want:
                failures.append(f"{key}: export config must be the global list plus "
                                f"{list(tags)} at {want_path.name}, got "
                                f"{Path(path).name}: "
                                f"{json.loads(Path(path).read_text())['include_tags'][-3:]}")
            else:
                print(f"  ok  {key} exports the global list plus {list(tags)}")

    # (4) The refusals, each on a copy of categories.json with one mutation.
    def entry(table_raw: dict, key: str) -> dict:
        for e in [*table_raw["categories"], *table_raw["curse_layers"],
                  *table_raw["density"]["layers"]]:
            if e["key"] == key:
                return e
        raise KeyError(key)

    def set_extra(key: str, value):
        def mutate(table_raw: dict) -> None:
            entry(table_raw, key)["extra_tags"] = value
        return mutate

    def drop_extra(key: str):
        def mutate(table_raw: dict) -> None:
            entry(table_raw, key).pop("extra_tags", None)
        return mutate

    density_key = raw["density"]["layers"][0]["key"]
    mutations = [
        ("no mutation (the control)", None),
        ("extra_tags on the non-count_only category park", set_extra("park", ["historic"])),
        ("a global key (amenity) as extra_tags", set_extra("curse_water", ["amenity"])),
        ("a runtime column (osm_type) as extra_tags", set_extra("curse_water", ["osm_type"])),
        ("extra_tags as a string, not a list", set_extra("curse_water", "historic")),
        ("a repeated key", set_extra("curse_historic_structure", ["historic", "historic"])),
        ("an empty key", set_extra("curse_water", [""])),
        (f"extra_tags on the density layer {density_key}",
         set_extra(density_key, ["historic"])),
        ("curse_historic_structure without its extra_tags (`where` reads an unwritten "
         "column)", drop_extra("curse_historic_structure")),
    ]
    for label, mutate in mutations:
        mutated = copy.deepcopy(raw)
        try:
            if mutate is not None:
                mutate(mutated)
        except KeyError as exc:
            failures.append(f"load_table refusal ({label}): no layer {exc} to mutate")
            continue
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "categories.json"
            path.write_text(json.dumps(mutated, indent=2) + "\n", encoding="utf-8")
            try:
                build.load_table(path)
            except SystemExit as exc:
                if mutate is None:
                    failures.append(f"load_table refused an unmutated copy: {exc}")
                else:
                    print(f"  ok  refused: {label} ({str(exc)[:90]})")
            else:
                if mutate is None:
                    print("  ok  an unmutated copy of categories.json loads")
                else:
                    failures.append(f"load_table accepted {label}")

    # (5) No feature layer's `where` passes a feature on identity columns alone, so an
    # object pulled in only by a scoped key can never become a record there.
    passing = []
    for layer in table.feature_layers:
        got = build.rewrite_where(layer.where, IDENTITY, key=layer.key)
        if got is not None:
            passing.append((layer.key, got))
    if passing:
        failures.append(f"`where` over identity columns alone must fold to None: {passing}")
    else:
        print(f"  ok  all {len(table.feature_layers)} feature `where` clauses fold to None "
              "over identity columns alone")

    # (6) Every column a `where` reads is written by its export (load_table's guard).
    unwritten = []
    for layer in table.feature_layers:
        allowed = {c.lower() for c in [*IDENTITY, *table.include_tags, *extra(layer)]}
        read = {c.lower() for c in build._atom_columns(build._where_tokens(layer.where))}
        if not read <= allowed:
            unwritten.append((layer.key, sorted(read - allowed)))
    if unwritten:
        failures.append(f"`where` reads columns no export writes: {unwritten}")
    else:
        print("  ok  every `where` reads only identity, global and its own extra columns")

    # (7) The layer universe both scripts see, and the geometry classes.
    merged = merge.load_table()
    in_count_only = [key for key in VOL1_LAYER_KEYS if key not in merged["count_only"]]
    if in_count_only:
        failures.append(f"merge.py does not merge {in_count_only} as count_only")
    elif len(merged["identity"]) != 31 or \
            len(merged["identity"]) + len(merged["count_only"]) != 40:
        failures.append(f"merge.py: {len(merged['identity'])} identity + "
                        f"{len(merged['count_only'])} count_only layers, expected 31 + 9 = 40")
    else:
        print("  ok  merge.py: 31 identity + 9 count_only = 40, the four Vol. 1 keys count_only")
    if len(table.feature_layers) != 40:
        failures.append(f"build.py: {len(table.feature_layers)} feature layers, expected 40")
    else:
        print("  ok  build.py: 40 feature layers")
    want_geometry = {"curse_fruit_source": "point,linestring,polygon",
                     "curse_historic_structure": "point,linestring,polygon",
                     "curse_post_office": "point,linestring,polygon",
                     "curse_retail_shop": "point,polygon"}
    got_geometry = {key: by_key[key].geometry for key in want_geometry if key in by_key}
    if got_geometry != want_geometry:
        failures.append(f"Vol. 1 geometry classes {got_geometry}, expected {want_geometry} "
                        "(only retail takes the shop category's measured point,polygon)")
    else:
        print("  ok  curse_retail_shop is point,polygon; the other three keep the default")

    # (8) Each value list is kept twice, once in the osmium `filter` and once in the
    # `where`. A value only the `where` names never reaches the cut, so the count is short
    # and can read a false zero; a value only the filter names is cut and exported for
    # nothing. The three allowlist layers must name the same values in both, key by key.
    # `curse_retail_shop` is the `shop` category's cut narrowed by its `where` alone, so
    # its filter and geometry must be `shop`'s (stage 1 gains nothing from it, and the
    # point,polygon audit of `shop` covers it), and its `where` must be `shop`'s AND more.
    def filter_values(layer) -> dict[str, set[str]] | None:
        out: dict[str, set[str]] = {}
        for expression in layer.filter:
            match = re.fullmatch(r"nwr/([A-Za-z_:]+)=([^=]+)", expression)
            if match is None:
                return None
            out.setdefault(match.group(1), set()).update(match.group(2).split(","))
        return out

    def where_values(layer) -> dict[str, set[str]] | None:
        tree = build._parse_where(build._where_tokens(layer.where))
        atoms = tree[1] if tree[0] == "or" else [tree]
        out: dict[str, set[str]] = {}
        for node in atoms:
            if node[0] != "atom":
                return None
            kinds = [kind for kind, _, _, _ in node[1]]
            texts = [text for _, text, _, _ in node[1]]
            literals = [text[1:-1].replace("''", "'") for kind, text, _, _ in node[1]
                        if kind == "literal"]
            if kinds[:3] == ["word", "op", "literal"] and texts[1] == "=" and len(kinds) == 3:
                pass
            elif kinds[:3] == ["word", "word", "punct"] and texts[1].upper() == "IN":
                pass
            else:
                return None
            out.setdefault(texts[0], set()).update(literals)
        return out

    drifted = []
    for key in ("curse_fruit_source", "curse_historic_structure", "curse_post_office"):
        if key not in by_key:
            drifted.append((key, "missing"))
            continue
        got_filter, got_where = filter_values(by_key[key]), where_values(by_key[key])
        if got_filter is None or got_where is None or got_filter != got_where:
            drifted.append((key, {
                "filter only": {k: sorted(v - (got_where or {}).get(k, set()))
                                for k, v in (got_filter or {}).items()},
                "where only": {k: sorted(v - (got_filter or {}).get(k, set()))
                               for k, v in (got_where or {}).items()}}))
    if drifted:
        failures.append(f"Vol. 1 `filter` and `where` must name the same values, key by key: "
                        f"{drifted}")
    else:
        sizes = {key: sum(len(v) for v in filter_values(by_key[key]).values())
                 for key in ("curse_fruit_source", "curse_historic_structure",
                             "curse_post_office")}
        print(f"  ok  filter and where name the same values, key by key: {sizes}")
    shop = next((layer for layer in table.categories if layer.key == "shop"), None)
    retail = by_key.get("curse_retail_shop")
    if shop is None or retail is None or tuple(retail.filter) != tuple(shop.filter) \
            or tuple(shop.filter) != ("nwr/shop",) or retail.geometry != shop.geometry \
            or not retail.where.startswith(f"{shop.where} AND "):
        failures.append("curse_retail_shop must reuse the shop category's filter "
                        f"(['nwr/shop']) and geometry, and narrow shop's `where` with AND: "
                        f"filter {retail and retail.filter}, geometry "
                        f"{retail and retail.geometry}, where {retail and retail.where[:60]}")
    else:
        print("  ok  curse_retail_shop is the shop category's filter and geometry, its "
              "`where` narrowed with AND")


def check_export_layer_wiring(build, failures: list[str]) -> None:
    """
    `export_layer` must hand `osmium export` the config of the layer it exports. Step (3)
    of the scoping check calls `export_config` directly, so it cannot see the call site:
    if `export_layer` stopped passing `layer`, `curse_historic_structure` would export
    without `historic`, its `where` would fold to None in every shard, the layer would be
    dropped, and merge.py would publish `features: 0`, a planet-wide silent zero. Here
    `build.run` is stubbed and `export_layer` itself runs, for the four Vol. 1 layers and
    the plain `park`: at the `osmium export` call the stub reads the file named after
    `--config` (one path, rewritten per export, so it must be read then) and the config
    must be a32256f's bytes plus the layer's own `extra_tags`. A mutant that drops the
    layer argument must fail the same comparison, so the check cannot pass vacuously.
    GDAL-free and osmium-free.
    """
    print("\n=== export_layer wiring (stubbed osmium) ===")
    table = build.load_table(build.TABLE_PATH)
    by_key = {layer.key: layer for layer in table.feature_layers}
    cases = [(key, [*HEAD_INCLUDE_TAGS, *VOL1_EXTRA_TAGS.get(key, ())])
             for key in (*VOL1_LAYER_KEYS, "park")]
    real_run = build.run
    real_export_config = build.export_config

    def exported(layer, work: Path, source: Path) -> tuple[list[list[str]], bytes | None]:
        calls: list[list[str]] = []
        config: dict[str, bytes] = {}

        def fake_run(cmd, **kwargs):
            calls.append(list(cmd))
            if list(cmd[:2]) == ["osmium", "export"] and "--config" in cmd:
                config["bytes"] = Path(cmd[list(cmd).index("--config") + 1]).read_bytes()

        build.run = fake_run
        try:
            build.export_layer(source, layer, work, table, force=True)
        finally:
            build.run = real_run
        return calls, config.get("bytes")

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        source = tmp / "interesting.osm.pbf"
        source.write_bytes(b"")          # never read: build.run is stubbed
        work = tmp / "work"
        work.mkdir()
        for key, tags in cases:
            if key not in by_key:
                failures.append(f"export_layer wiring: no layer {key} in the table")
                continue
            layer = by_key[key]
            calls, got = exported(layer, work, source)
            want = head_export_config(tags).encode("utf-8")
            kinds = [cmd[:2] for cmd in calls]
            if kinds != [["osmium", "tags-filter"], ["osmium", "export"]]:
                failures.append(f"export_layer({key}) ran {kinds}, expected tags-filter "
                                "then export")
            elif calls[0][3:3 + len(layer.filter)] != list(layer.filter):
                failures.append(f"export_layer({key}): tags-filter got {calls[0][3:]}, "
                                f"expected the layer's own filter {list(layer.filter)}")
            elif f"--geometry-types={layer.geometry}" not in calls[1]:
                failures.append(f"export_layer({key}): export lacks "
                                f"--geometry-types={layer.geometry}")
            elif got != want:
                tail = (json.loads(got)["include_tags"][-3:] if got else None)
                failures.append(f"export_layer({key}): osmium export saw include_tags ending "
                                f"{tail}, expected the global list plus {list(VOL1_EXTRA_TAGS.get(key, ()))}"
                                " — export_layer must pass its layer to export_config")
            else:
                extra = VOL1_EXTRA_TAGS.get(key, ())
                print(f"  ok  export_layer({key}) exports "
                      + (f"the global list plus {list(extra)}" if extra
                         else "a32256f's config bytes"))

        # The mutant: export_config called without the layer. The historic layer must fail.
        build.export_config = lambda work_dir, tbl, layer=None: real_export_config(work_dir, tbl)
        try:
            _, got = exported(by_key["curse_historic_structure"], work, source)
        finally:
            build.export_config = real_export_config
        if got == head_export_config([*HEAD_INCLUDE_TAGS, "historic"]).encode("utf-8"):
            failures.append("export_layer wiring: a mutant that drops the layer argument still "
                            "exported historic, so the check above cannot catch it")
        else:
            print("  ok  a mutant that drops the layer argument loses historic, and is caught")


def check_density_clip(build, failures: list[str]) -> None:
    """
    `--clip-region`: the sharded-density exactness rule (DESIGN.md §Phase 3).

    Geofabrik extracts overlap their neighbours, so a way counts iff its first node
    falls inside the shard's assigned region, and a tree node iff its location does.
    Fixture: two building ways and two tree nodes, one of each inside a unit-square
    region. Unclipped everything counts; clipped, exactly the inside pair does.
    `build.run` is stubbed to capture the geojsonl grid, so no GDAL is needed.
    """
    print("\n=== density --clip-region ===")
    table = build.load_table(build.TABLE_PATH)

    osm_xml = """<?xml version='1.0' encoding='UTF-8'?>
<osm version="0.6" generator="test-update.py">
  <node id="1" version="1" lat="0.4" lon="0.4"/>
  <node id="2" version="1" lat="0.4" lon="0.6"/>
  <node id="3" version="1" lat="0.6" lon="0.6"/>
  <node id="4" version="1" lat="0.4" lon="1.5"/>
  <node id="5" version="1" lat="0.4" lon="1.7"/>
  <node id="6" version="1" lat="0.6" lon="1.7"/>
  <node id="7" version="1" lat="0.2" lon="0.2">
    <tag k="natural" v="tree"/>
  </node>
  <node id="8" version="1" lat="0.2" lon="1.2">
    <tag k="natural" v="tree"/>
  </node>
  <way id="10" version="1">
    <nd ref="1"/><nd ref="2"/><nd ref="3"/>
    <tag k="building" v="yes"/>
  </way>
  <way id="11" version="1">
    <nd ref="4"/><nd ref="5"/><nd ref="6"/>
    <tag k="building" v="yes"/>
  </way>
</osm>
"""
    clip = {
        "type": "Feature",
        "properties": {"id": "test/unit-square"},
        "geometry": {"type": "Polygon",
                     "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]},
    }

    def totals(grid_lines: list[str], key: str) -> int:
        return sum(json.loads(line)["properties"].get(key, 0)
                   for line in grid_lines if line.strip())

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        planet = tmp / "fixture.osm"
        planet.write_text(osm_xml, encoding="utf-8")
        clip_path = tmp / "clip.geojson"
        clip_path.write_text(json.dumps(clip), encoding="utf-8")

        captured: dict[str, list[str]] = {}
        real_run = build.run

        def fake_run(cmd, **kwargs):
            # stage_density's single `run` is ogr2ogr geojsonl->fgb; grab the grid.
            grid = tmp / "work" / "density.geojsonl"
            captured["lines"] = grid.read_text(encoding="utf-8").splitlines()

        build.run = fake_run
        try:
            for label, clip_region, want_building, want_tree in (
                    ("unclipped", None, 2, 2),
                    ("clipped to the unit square", clip_path, 1, 1)):
                (tmp / "work").mkdir(exist_ok=True)
                out = tmp / f"out-{'clip' if clip_region else 'noclip'}"
                out.mkdir()
                captured.clear()
                result = build.stage_density(planet, tmp / "work", out, table,
                                             force=True, clip_region=clip_region)
                lines = captured.get("lines", [])
                got_building = totals(lines, "building")
                got_tree = totals(lines, "tree")
                print(f"  -> {label}: building={got_building}, tree={got_tree}, "
                      f"cells={len(lines)}")
                if result is None:
                    failures.append(f"density clip ({label}): stage returned None")
                if got_building != want_building or got_tree != want_tree:
                    failures.append(
                        f"density clip ({label}): expected building={want_building} "
                        f"tree={want_tree}, got building={got_building} "
                        f"tree={got_tree} — a first node inside the region must "
                        "count and one in the buffer outside must not")
                else:
                    print(f"  ok  {label}")
        finally:
            build.run = real_run

    # --unlink-source deletes stage 4's only input, so it must be refused with a
    # density build up front, for that reason. (main() mkdirs --out/--work first.)
    with tempfile.TemporaryDirectory() as gate_tmp:
        base = ["--planet", str(Path(gate_tmp) / "does-not-exist.osm.pbf"),
                "--no-fetch", "--out", str(Path(gate_tmp) / "out"),
                "--work", str(Path(gate_tmp) / "work"), "--unlink-source"]
        try:
            build.main(base)
        except SystemExit as exc:
            if "--unlink-source" in str(exc):
                print("  ok  --unlink-source with a density build is refused up front")
            else:
                failures.append(
                    f"--unlink-source + density: refused for the wrong reason: {exc}")
        else:
            failures.append("--unlink-source + density: not refused at all")

        try:
            build.main([*base, "--skip-density"])
        except SystemExit as exc:
            if "--unlink-source" in str(exc):
                failures.append(
                    "--unlink-source with --skip-density must pass the gate "
                    f"(it failed with: {exc})")
            else:
                # Fails later on the missing planet file: the gate let it through.
                print("  ok  --unlink-source with --skip-density passes the gate")
        else:
            failures.append(
                "--unlink-source --skip-density on a missing planet ran to completion?")


def check_density_cache(build, failures: list[str]) -> None:
    """
    stage 4's skip-if-exists cache must be keyed on the `--clip-region` state (sha256
    of the region file, or "none", in a work-dir sidecar), or a grid counted under one
    clip is silently reused under another. `build.run` is stubbed to count builds and
    touch the output fgb, so no GDAL is needed.
    """
    print("\n=== density clip-state cache ===")
    table = build.load_table(build.TABLE_PATH)

    osm_xml = """<?xml version='1.0' encoding='UTF-8'?>
<osm version="0.6" generator="test-update.py">
  <node id="1" version="1" lat="0.4" lon="0.4"/>
  <node id="2" version="1" lat="0.4" lon="0.6"/>
  <way id="10" version="1">
    <nd ref="1"/><nd ref="2"/>
    <tag k="building" v="yes"/>
  </way>
</osm>
"""
    unit_square = {
        "type": "Feature",
        "properties": {"id": "test/unit-square"},
        "geometry": {"type": "Polygon",
                     "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]},
    }

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        planet = tmp / "fixture.osm"
        planet.write_text(osm_xml, encoding="utf-8")
        clip_path = tmp / "clip.geojson"
        clip_path.write_text(json.dumps(unit_square), encoding="utf-8")
        work = tmp / "work"
        work.mkdir()
        out = tmp / "out"
        out.mkdir()

        builds = {"n": 0}
        real_run = build.run

        def fake_run(cmd, **kwargs):
            # cmd[3] is ogr2ogr's output path; touch it so the cache sees a file.
            builds["n"] += 1
            Path(cmd[3]).touch()

        build.run = fake_run
        try:
            steps = [
                # (label, force, clip_region, builds expected after the call)
                ("first unclipped build", True, None, 1),
                ("same state again is skipped", False, None, 1),
                ("a NEW clip region must rebuild", False, clip_path, 2),
                ("same clip again is skipped", False, clip_path, 2),
            ]
            for label, force, clip_region, want in steps:
                build.stage_density(planet, work, out, table,
                                    force=force, clip_region=clip_region)
                if builds["n"] != want:
                    failures.append(
                        f"density cache ({label}): expected {want} build(s) so "
                        f"far, saw {builds['n']} — the skip-if-exists cache "
                        "ignored (or over-honoured) the --clip-region state")
                else:
                    print(f"  ok  {label}")

            # Same path, different bytes: the sidecar's sha256 must notice.
            unit_square["geometry"]["coordinates"] = \
                [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]]
            clip_path.write_text(json.dumps(unit_square), encoding="utf-8")
            build.stage_density(planet, work, out, table,
                                force=False, clip_region=clip_path)
            if builds["n"] != 3:
                failures.append(
                    "density cache (changed clip file contents): expected a "
                    f"rebuild (3 builds), saw {builds['n']} — a changed clip "
                    "silently reused the stale grid")
            else:
                print("  ok  changed clip file contents rebuild")
        finally:
            build.run = real_run


def check_filter_cache(build, failures: list[str]) -> None:
    """
    stage 1's skip-if-exists cache must be keyed on the filter union (sha256 of the
    sorted expressions, one per line, in a work-dir sidecar), or a resumed local build
    reuses an intermediate cut before a layer joined the table and that layer comes out
    short with no error. The sidecar goes BEFORE osmium runs, so a crash mid-run never
    validates a torn file. `build.run` is stubbed to count builds and touch the `-o`
    path, so no osmium is needed.
    """
    print("\n=== stage-1 filter-union cache ===")
    table = build.load_table(build.TABLE_PATH)

    def state_of(t) -> str:
        expressions = sorted({expr for layer in t.feature_layers for expr in layer.filter})
        return hashlib.sha256(("\n".join(expressions) + "\n").encode()).hexdigest()

    # One feature layer gains an expression no other layer has: the union changes.
    first = table.categories[0]
    widened = dataclasses.replace(table, categories=[
        dataclasses.replace(first, filter=(*first.filter, "nwr/test_update_probe=yes")),
        *table.categories[1:]])

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        planet = tmp / "planet.osm.pbf"
        planet.write_bytes(b"")          # never read: build.run is stubbed
        work = tmp / "work"
        work.mkdir()
        sidecar = work / "interesting.filter-state"

        builds = {"n": 0}
        real_run = build.run

        def fake_run(cmd, **kwargs):
            builds["n"] += 1
            Path(cmd[-1]).touch()        # the `-o` path: the cache must see a file

        def failing_run(cmd, **kwargs):
            raise RuntimeError("osmium died mid-run (stub)")

        def recorded() -> str | None:
            return sidecar.read_text(encoding="utf-8").strip() if sidecar.exists() else None

        build.run = fake_run
        try:
            steps = [
                # (label, table, force, builds expected after the call)
                ("first build", table, False, 1),
                ("the same union again is skipped", table, False, 1),
                ("a NEW filter expression rebuilds", widened, False, 2),
                ("--force rebuilds", widened, True, 3),
            ]
            for label, t, force, want in steps:
                build.stage_filter(planet, work, t, force=force)
                if builds["n"] != want:
                    failures.append(
                        f"filter cache ({label}): expected {want} build(s) so far, saw "
                        f"{builds['n']} — the stage-1 cache ignored (or over-honoured) "
                        "the filter union")
                elif recorded() != state_of(t):
                    failures.append(
                        f"filter cache ({label}): the sidecar records {recorded()!r}, "
                        f"expected sha256 of the sorted union, {state_of(t)!r}")
                else:
                    print(f"  ok  {label}")

            build.run = failing_run
            try:
                build.stage_filter(planet, work, table, force=True)
            except (RuntimeError, SystemExit):
                pass
            else:
                failures.append("filter cache: a failing osmium run did not propagate")
            if sidecar.exists():
                failures.append("filter cache: a failed run left a sidecar behind, which "
                                "would validate a torn intermediate")
            else:
                print("  ok  a failed run leaves no sidecar behind")

            build.run = fake_run
            build.stage_filter(planet, work, table, force=False)
            if builds["n"] != 4:
                failures.append("filter cache: with no sidecar the next run must rebuild, "
                                f"saw {builds['n']} build(s), expected 4")
            else:
                print("  ok  with no sidecar the next run rebuilds")
        finally:
            build.run = real_run


def check_table_stamp(build, failures: list[str]) -> None:
    """
    Every shard manifest stamps the feature-layer keys of the table that built it, and
    ci/merge-plan.py refuses a plan in which a feature shard's table lacks a planned
    layer: a full plan merges an uncarried layer to `features: 0`, which the client
    reads as a real zero. A manifest with no stamp is read as a32256f's 36-layer table,
    so a full plan refuses it and a canary of a layer it carried does not; a malformed
    stamp is refused whatever is planned. `--skip-cover-check` downgrades it to a
    warning, and an `--only-layers` plan checks only the layers it plans. GDAL-free.
    """
    print("\n=== shard table_layers stamp ===")
    table = build.load_table(build.TABLE_PATH)
    keys = sorted(layer.key for layer in table.feature_layers)

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        for partial in (False, True):
            out = tmp / f"out-{partial}"
            out.mkdir()
            build.stage_manifest(out, table, None, {}, partial=partial)
            written = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
            label = "a partial (--only) manifest" if partial else "a manifest"
            if written.get("table_layers") != keys or len(keys) != 40:
                failures.append(f"{label} must stamp table_layers with the table's 40 sorted "
                                f"feature-layer keys, got {written.get('table_layers')}")
            elif written.get("layers") != {}:
                failures.append(f"{label}: the stamp must not add layers: {written['layers']}")
            else:
                print(f"  ok  {label} stamps the whole table's 40 keys, layers untouched")

    spec = importlib.util.spec_from_file_location("merge_plan", HERE / "ci" / "merge-plan.py")
    plan_module = importlib.util.module_from_spec(spec)
    sys.modules["merge_plan"] = plan_module
    spec.loader.exec_module(plan_module)

    def plan(stamps: dict, extra: tuple = ()) -> tuple[int, str, str]:
        """Run merge-plan.py main() over feature manifests with these stamps (None = none).

        A shard stamped with a list carries a file for every key in it; any other shard
        carries `park` alone, as every shard built at a32256f did."""
        with tempfile.TemporaryDirectory() as ptmp:
            ptmp = Path(ptmp)
            shards = ptmp / "shards.json"
            shards.write_text(json.dumps({"coarse": [{"id": "a"}, {"id": "b"}], "fine": []}),
                              encoding="utf-8")
            feature = ptmp / "feature"
            for shard_id, stamp in stamps.items():
                (feature / shard_id).mkdir(parents=True)
                carried = stamp if isinstance(stamp, list) else ["park"]
                manifest = {"version": 1, "cell_deg": table.cell_deg,
                            "planet_timestamp": None,
                            "layers": {k: {"path": f"{k}.fgb", "bytes": 1000,
                                           "sha256": "0" * 64, "features": 3}
                                       for k in carried}}
                if stamp is not None:
                    manifest["table_layers"] = stamp
                (feature / shard_id / "manifest.json").write_text(json.dumps(manifest),
                                                                  encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                try:
                    rc = plan_module.main([
                        "--feature-manifests", str(feature), "--skip-density",
                        "--shards-json", str(shards), "--categories", str(build.TABLE_PATH),
                        *extra])
                except SystemExit as exc:
                    if isinstance(exc.code, str):
                        print(exc.code, file=sys.stderr)
                        rc = 1
                    else:
                        rc = exc.code or 0
            return rc, out.getvalue(), err.getvalue()

    def names(text: str, word: str) -> bool:
        return re.search(rf"(?<![\w./-]){re.escape(word)}(?![\w/-])", text) is not None

    lacking = [k for k in keys if k != "curse_post_office"]

    rc, out, err = plan({"a": keys, "b": keys})
    try:
        jobs = len(json.loads(out.splitlines()[0])["layers_matrix"]) if out else 0
    except (ValueError, KeyError, IndexError):
        jobs = -1
    if rc != 0 or jobs != 40:
        failures.append(f"merge-plan: two shards stamped with the full table must plan 40 "
                        f"layer jobs, got rc={rc}, {jobs} job(s): {err.strip()[:200]}")
    else:
        print("  ok  fully stamped shards plan 40 layer jobs")

    unstamped = plan_module.UNSTAMPED_TABLE_LAYERS
    if len(unstamped) != 36 or not unstamped <= set(keys) \
            or not unstamped.isdisjoint(VOL1_LAYER_KEYS):
        failures.append(f"merge-plan: UNSTAMPED_TABLE_LAYERS must be a32256f's 36 layer keys, "
                        f"none of them Vol. 1's: {sorted(unstamped)}")
    else:
        print("  ok  an absent stamp reads as a32256f's 36 layers, none of the Vol. 1 four")

    rc, _, err = plan({"a": keys, "b": None})
    if rc != 1 or not names(err, "b") or not all(k in err for k in VOL1_LAYER_KEYS):
        failures.append(f"merge-plan: a full plan over a shard with no table_layers stamp must "
                        f"be refused by name, naming the four Vol. 1 layers it lacks (rc 1), "
                        f"got rc={rc}: {err.strip()[:300]}")
    else:
        print("  ok  a full plan over an unstamped shard is refused, naming it and the four "
              "layers it lacks")

    rc, out, err = plan({"a": None, "b": None}, ("--only-layers", "park"))
    if rc != 0 or not out:
        failures.append(f"merge-plan: an --only-layers park canary over unstamped shards must "
                        f"plan (park is in a32256f's table), got rc={rc}: {err.strip()[:200]}")
    else:
        print("  ok  an --only-layers canary of a pre-stamp layer plans over unstamped shards")

    rc, _, err = plan({"a": keys, "b": None}, ("--only-layers", "park,curse_post_office"))
    if rc != 1 or not names(err, "b") or "curse_post_office" not in err \
            or "older layer table" not in err:
        failures.append(f"merge-plan: a canary planning a Vol. 1 layer over a mixed shard set "
                        f"(one unstamped) must be refused by the table check, naming the shard "
                        f"and the layer, got rc={rc}: {err.strip()[:200]}")
    else:
        print("  ok  ...but one that plans a Vol. 1 layer over a mixed set is refused, naming "
              "the unstamped shard and the layer")

    rc, _, err = plan({"a": keys, "b": "park"}, ("--only-layers", "park"))
    if rc != 1 or not names(err, "b"):
        failures.append(f"merge-plan: a malformed stamp (a string) must be refused by name "
                        f"whatever is planned, got rc={rc}: {err.strip()[:200]}")
    else:
        print("  ok  a malformed stamp is refused by name, even for a canary")

    rc, _, err = plan({"a": keys, "b": lacking})
    if rc != 1 or "curse_post_office" not in err:
        failures.append(f"merge-plan: a stamp lacking a planned layer must be refused naming "
                        f"it (curse_post_office), got rc={rc}: {err.strip()[:200]}")
    else:
        print("  ok  a stamp lacking a planned layer is refused, naming the layer")

    rc, _, err = plan({"a": keys, "b": None}, ("--skip-cover-check",))
    if rc != 0 or "warning" not in err.lower():
        failures.append(f"merge-plan: --skip-cover-check must downgrade the stamp refusal "
                        f"to a warning, got rc={rc}: {err.strip()[:200]}")
    else:
        print("  ok  --skip-cover-check downgrades it to a warning")

    rc, _, err = plan({"a": keys, "b": lacking}, ("--only-layers", "park"))
    if rc != 0:
        failures.append(f"merge-plan: --only-layers park must not care that a stamp lacks "
                        f"curse_post_office, got rc={rc}: {err.strip()[:200]}")
    else:
        print("  ok  an --only-layers plan checks only the layers it plans")


def check_route_assembly(transit, failures: list[str]) -> None:
    """
    build-transit.py's relation assembly, which fails silently when it fails.
    Each fixture is a shape from the 14-city corpus reduced to its pathology:

      * member ways out of order, one reversed: re-chain into one line, seeded at
        the smallest degree-1 node id, not the first-listed member;
      * a circle line with no degree-1 endpoint: seeded from the smallest way id;
      * a disconnected relation: a MultiLineString, longest first, never bridged;
      * a junction: the branch spills into its own part;
      * legacy `forward`/`backward` roles kept as path ways, platform way members
        kept out of the geometry, stops interleaved after ways, and junk roles
        (`inactive`, `"station "`) ignored without crashing;
      * one stop out of sequence: back in travel order by projection;
      * a relation whose stops run the other way stays the other way, since the
        chainer cannot know direction and a feed needs both direction relations;
      * determinism: reordering way members gives byte-identical output.
    """
    print("\n=== transit route assembly ===")

    def segment(way_id, nodes, coords):
        return transit.Segment(way_id, nodes[0], nodes[-1], tuple(coords))

    def straight(lon0, lon1, steps=1, lat=52.5):
        span = (lon1 - lon0) / steps
        return [(round(lon0 + span * i, 7), lat) for i in range(steps + 1)]

    # ── 1. out-of-order members, one reversed ──────────────────────────────
    # Four 0.01° pieces listed 3, 1, 4, 2 with piece 4 backwards; node ids ascend
    # along the line, so the walk runs node 1 → 5.
    pieces = [
        segment(203, [3, 4], straight(13.02, 13.03)),
        segment(201, [1, 2], straight(13.00, 13.01)),
        segment(204, [5, 4], straight(13.04, 13.03)),
        segment(202, [2, 3], straight(13.01, 13.02)),
    ]
    parts = transit.chain_segments(pieces)
    if len(parts) != 1:
        failures.append(f"scrambled member ways chained into {len(parts)} parts, "
                        "expected one continuous line")
    elif parts[0][0] != (13.0, 52.5) or parts[0][-1] != (13.04, 52.5):
        failures.append(
            f"re-chained line runs {parts[0][0]} → {parts[0][-1]}, expected "
            "13.00 → 13.04 (seeded at the smallest degree-1 node)")
    elif len(parts[0]) != 5:
        failures.append(f"re-chained line has {len(parts[0])} coordinates, "
                        "expected 5 — a shared node was duplicated or dropped")
    else:
        print("  ok  scrambled and reversed member ways re-chain into one line")

    # ── 2. a circle line ───────────────────────────────────────────────────
    ring = [
        segment(301, [11, 12], [(13.0, 52.5), (13.01, 52.5)]),
        segment(302, [12, 13], [(13.01, 52.5), (13.01, 52.51)]),
        segment(303, [13, 14], [(13.01, 52.51), (13.0, 52.51)]),
        segment(304, [14, 11], [(13.0, 52.51), (13.0, 52.5)]),
    ]
    parts = transit.chain_segments(ring)
    if len(parts) != 1 or parts[0][0] != parts[0][-1]:
        failures.append(
            f"a circle line came back as {len(parts)} part(s), closed="
            f"{bool(parts) and parts[0][0] == parts[0][-1]} — a loop has no "
            "degree-1 endpoint and must be seeded from the smallest way id")
    else:
        print("  ok  a circle line with no endpoints closes into one part")

    # ── 3. genuinely disconnected, longest part first ──────────────────────
    split = [
        segment(402, [21, 22], straight(13.30, 13.31)),          # ~0.01°
        segment(401, [31, 32], straight(13.00, 13.05, steps=5)),  # ~0.05°
    ]
    parts = transit.chain_segments(split)
    if len(parts) != 2:
        failures.append(f"a disconnected relation gave {len(parts)} part(s), "
                        "expected 2 — a gap must never be bridged")
    elif parts[0][0] != (13.0, 52.5):
        failures.append("MultiLineString parts must come back longest-first; "
                        f"part 0 starts at {parts[0][0]}")
    else:
        print("  ok  a disconnected relation is a MultiLineString, longest first")

    # ── 4. a junction spills a branch ──────────────────────────────────────
    fork = [
        segment(501, [41, 42], straight(13.00, 13.01)),
        segment(502, [42, 43], straight(13.01, 13.02)),
        segment(503, [42, 44], [(13.01, 52.5), (13.01, 52.52)]),
    ]
    parts = transit.chain_segments(fork)
    if len(parts) != 2 or sum(len(part) for part in parts) < 5:
        failures.append(f"a junction gave {len(parts)} part(s) totalling "
                        f"{sum(len(part) for part in parts)} coordinates — the "
                        "branch must survive as its own part")
    else:
        print("  ok  a junction spills its branch into a second part")

    # ── 5. roles, stop order, and determinism, through assemble() ──────────
    ways = {piece.way_id: piece for piece in pieces}
    nodes = {
        node_id: {"id": node_id, "name": name, "name_en": name_en,
                  "lat": 52.5, "lon": lon}
        for node_id, name, name_en, lon in (
            (101, "Alpha", "Alpha", 13.005),
            (102, "Beta", None, 13.015),
            (103, "Gamma", "Gamma", 13.025),
            (104, "Delta", None, 13.035),
        )
    }
    members = [
        ("n", 101, "stop"),
        ("n", 102, "stop"),
        ("n", 104, "stop"),                                  # one out of sequence
        ("w", 203, ""),
        ("w", 999, "platform"),                              # a platform WAY
        ("w", 201, "forward"),                               # legacy path roles
        ("n", 902, "inactive"),                              # junk, ignored
        ("w", 204, "backward"),
        ("w", 202, ""),
        ("n", 103, "stop_exit_only"),                        # interleaved, after ways
        ("n", 901, transit.normalise_role("station ")),      # trailing space
    ]
    relation = {
        "id": 4242,
        "tags": {"name": "U-Fixture", "ref": "UF", "colour": "#009FDF",
                 "route": "subway", "interval": "10"},
        "members": members,
    }

    counts = transit.Counts()
    feature = transit.assemble(relation, ways, nodes, counts)
    if feature is None:
        failures.append("assemble() dropped a relation with four stops and a "
                        "resolvable line")
    else:
        stops = json.loads(feature["properties"]["stops"])
        if [stop[0] for stop in stops] != [101, 102, 103, 104]:
            failures.append(
                f"stops must come back in travel order by projection, got "
                f"{[stop[0] for stop in stops]}")
        else:
            print("  ok  a displaced, interleaved stop is put back in travel order")
        if stops[1][2] is not None:
            failures.append("a missing name:en must be null inside the stops JSON, "
                            f"got {stops[1][2]!r}")
        if len(feature["geometry"]["coordinates"]) != 1:
            failures.append(
                "the platform way must not reach the geometry — expected one "
                f"part, got {len(feature['geometry']['coordinates'])}")
        elif len(feature["geometry"]["coordinates"][0]) != 5:
            failures.append(
                "forward/backward members must count as path ways — expected a "
                f"5-point line, got "
                f"{len(feature['geometry']['coordinates'][0])}")
        else:
            print("  ok  platform members are excluded and legacy roles are not")
        if counts.platform_members != 1 or counts.other_roles != 2:
            failures.append(
                f"role accounting is off: {counts.platform_members} platform "
                f"member(s), {counts.other_roles} in other roles, expected 1 and 2")
        else:
            print("  ok  platform and junk roles are counted, not crashed on")
        absent = [key for key, _ in transit.TAG_COLUMNS
                  if key not in feature["properties"]]
        if absent:
            failures.append(
                f"every column must ship on every feature (a GeoJSONSeq column "
                f"that is null everywhere has no type to infer): missing {absent}")
        elif feature["properties"]["duration"] != transit.ABSENT:
            failures.append("an absent tag must ship as the empty string, got "
                            f"{feature['properties']['duration']!r}")
        else:
            print("  ok  absent tags ship as empty strings, schema pinned")

        # The same relation walked the other way; only the member order says so.
        opposite = dict(relation, id=4243, members=[
            member for member in members if member[0] != "n"
        ] + [("n", node_id, "stop") for node_id in (104, 103, 102, 101)])
        against = transit.assemble(opposite, ways, nodes, transit.Counts())
        order = [stop[0] for stop in json.loads(against["properties"]["stops"])]
        if order != [104, 103, 102, 101]:
            failures.append(
                "the member list decides which end is the start — a relation "
                f"listing its stops southbound must stay southbound, got {order}")
        else:
            print("  ok  the opposite direction relation stays the opposite way")

        shuffled = dict(relation, members=(
            [member for member in members if member[0] == "n"]
            + list(reversed([member for member in members if member[0] == "w"]))))
        again = transit.assemble(shuffled, ways, nodes, transit.Counts())
        if json.dumps(again, sort_keys=True) != json.dumps(feature, sort_keys=True):
            failures.append("assemble() is not independent of way-member order — "
                            "the one thing the corpus says cannot be trusted")
        else:
            print("  ok  reordering the way members changes nothing")

    # ── 6. the two rejections ──────────────────────────────────────────────
    counts = transit.Counts()
    stopless = {"id": 7, "tags": {}, "members": [("w", 201, "")]}
    if transit.assemble(stopless, ways, nodes, counts) is not None \
            or counts.no_stops != 1:
        failures.append("a relation with no stop members must be dropped and "
                        "counted — it is a line nobody can board")
    else:
        print("  ok  a stopless relation is dropped")

    counts = transit.Counts()
    lineless = {"id": 8, "tags": {},
                "members": [("n", 101, "stop"), ("w", 8888, "")]}
    if transit.assemble(lineless, ways, nodes, counts) is not None \
            or counts.no_geometry != 1 or counts.unresolved_ways != 1:
        failures.append("a relation whose member ways are all outside the extract "
                        "must be dropped, with the unresolved members counted")
    else:
        print("  ok  a relation with no resolvable geometry is dropped")


def check_merge_discovery(merge, failures: list[str]) -> None:
    """
    find_shards hardening: symlinked directories are followed under a visited-realpath
    guard, so a cycle terminates with the shard found once, while a shard reached
    twice is a hard error naming both paths (density double-counts). --shards itself
    is a shard candidate; stray root .fgb without a manifest is the usual error.
    """
    print("\n=== merge.py shard discovery ===")

    def manifest_dir(path: Path) -> Path:
        path.mkdir(parents=True, exist_ok=True)
        (path / "manifest.json").write_text('{"layers": {}}', encoding="utf-8")
        return path

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)

        # --shards pointing straight at ONE build directory is a single-shard merge.
        root = manifest_dir(tmp / "single")
        found = merge.find_shards(root)
        if found != [root]:
            failures.append(f"root manifest.json: expected [{root}], got {found}")
        else:
            print("  ok  a root manifest.json is a single-shard merge")

        # Stray .fgb at the root without a manifest: same hard error as anywhere.
        stray = tmp / "stray"
        stray.mkdir()
        (stray / "leftover.fgb").write_bytes(b"")
        manifest_dir(stray / "good")
        try:
            merge.find_shards(stray)
        except SystemExit as exc:
            if str(stray) in str(exc) and "manifest.json" in str(exc):
                print("  ok  stray root .fgb without a manifest is a hard error")
            else:
                failures.append(f"stray root .fgb: wrong error: {exc}")
        else:
            failures.append("stray root .fgb without a manifest was not an error")
        found = merge.find_shards(stray, allow_incomplete=True)
        if found != [stray / "good"]:
            failures.append(
                f"stray root .fgb with --allow-incomplete: expected the one good "
                f"shard, got {found}")
        else:
            print("  ok  --allow-incomplete still finds the good shard under it")

        # Nested discovery is unchanged.
        nested = tmp / "nested"
        manifest_dir(nested / "eu" / "de" / "berlin")
        manifest_dir(nested / "michigan")
        found = merge.find_shards(nested)
        want = [nested / "eu" / "de" / "berlin", nested / "michigan"]
        if found != want:
            failures.append(f"nested discovery: expected {want}, got {found}")
        else:
            print("  ok  nested shards still found in sorted relative order")

        # A symlink back to an ancestor: the guard cuts the cycle, shard found once.
        loopy = tmp / "loopy"
        shard = manifest_dir(loopy / "shard1")
        (loopy / "loop").symlink_to(loopy, target_is_directory=True)
        try:
            found = merge.find_shards(loopy)
        except (SystemExit, OSError) as exc:
            failures.append(f"symlink loop: discovery failed instead of "
                            f"terminating cleanly: {exc}")
        else:
            if found != [shard]:
                failures.append(
                    f"symlink loop: expected exactly [{shard}] once, got {found}")
            else:
                print("  ok  symlink loop: cycle cut, shard discovered "
                      "exactly once")

        # Symlinks to out-of-tree shard builds are followed.
        outside = manifest_dir(tmp / "outside-build")
        linktree = tmp / "linktree"
        linktree.mkdir()
        (linktree / "michigan").symlink_to(outside, target_is_directory=True)
        found = merge.find_shards(linktree)
        if found != [linktree / "michigan"]:
            failures.append(
                f"out-of-tree symlinked shard: expected "
                f"[{linktree / 'michigan'}], got {found}")
        else:
            print("  ok  a symlink to an out-of-tree shard build is followed")

        # Two routes to the same shard (real dir plus symlink alias): hard error.
        dup2 = tmp / "dup2"
        real_shard = manifest_dir(dup2 / "shard1")
        (dup2 / "alias").symlink_to(real_shard, target_is_directory=True)
        try:
            merge.find_shards(dup2)
        except SystemExit as exc:
            if "twice" in str(exc):
                print("  ok  a shard reachable via two routes is a hard error")
            else:
                failures.append(f"alias duplicate: wrong error: {exc}")
        else:
            failures.append(
                "a shard reachable twice (real dir + symlink alias) was not "
                "an error")

        # The guard itself: two paths resolving to one shard realpath must error
        # naming both. Simulated by collapsing two real dirs to one realpath.
        dup = tmp / "dup"
        a = manifest_dir(dup / "dup-a")
        b = manifest_dir(dup / "dup-b")
        real_realpath = merge.os.path.realpath

        def fake_realpath(path, *args, **kwargs):
            return real_realpath(path, *args, **kwargs).replace("dup-b", "dup-a")

        merge.os.path.realpath = fake_realpath
        try:
            try:
                merge.find_shards(dup)
            except SystemExit as exc:
                if str(a) in str(exc) and str(b) in str(exc):
                    print("  ok  a shard reached twice is a hard error "
                          "naming both paths")
                else:
                    failures.append(f"duplicate shard: error must name both "
                                    f"paths ({a}, {b}): {exc}")
            else:
                failures.append(
                    "duplicate shard (same realpath twice) was not an error")
        finally:
            merge.os.path.realpath = real_realpath


def check_merge_manifest(merge, failures: list[str]) -> None:
    """
    merge.py's manifest rules, through main() with empty-layer shards so no GDAL runs
    (the out-of-band placers are stubbed):

      * zero density contributions is a hard error (a features:0 entry would be
        trusted as a real zero); `--allow-missing-density` omits the layer instead;
      * feature layers keep their explicit features:0 entries;
      * an --only merge-into drops stale keys, keeps the oldest planet_timestamp,
        and hard-errors on a cell_deg mismatch.
    """
    print("\n=== merge.py manifest rules ===")
    table = merge.load_table()
    cell = table["cell_deg"]
    shard_ts = "2026-03-01T00:00:00Z"

    # Both out-of-band placers are hardlink-and-ogrinfo; stub them.
    real_place_admin = merge.place_admin
    real_place_transit = merge.place_transit
    merge.place_admin = lambda src, out: {
        "path": "admin.stub.fgb", "bytes": 1, "sha256": "0" * 64, "features": 1}
    merge.place_transit = lambda src, out: {
        "path": "transit_route.stub.fgb", "bytes": 1, "sha256": "1" * 64,
        "features": 1}
    try:
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            shards = tmp / "shards"
            shard = shards / "empty-region"
            shard.mkdir(parents=True)
            (shard / "manifest.json").write_text(json.dumps({
                "version": 1, "layers": {},
                "planet_timestamp": shard_ts, "cell_deg": cell,
            }), encoding="utf-8")
            admin = tmp / "admin.fgb"
            admin.write_bytes(b"stub")
            transit = tmp / "transit_route.fgb"
            transit.write_bytes(b"stub")
            base = ["--shards", str(shards), "--admin", str(admin),
                    "--transit", str(transit), "--work", str(tmp / "work")]

            # Zero density contributions: refused, pointing at the escape hatch.
            out1 = tmp / "out-refused"
            try:
                merge.main([*base, "--out", str(out1)])
            except SystemExit as exc:
                if "density" in str(exc) and "--allow-missing-density" in str(exc):
                    print("  ok  zero density contributions is a hard error")
                else:
                    failures.append(f"missing density: wrong error: {exc}")
            else:
                failures.append("a merge with zero density contributions passed")
            if (out1 / "manifest.json").exists():
                failures.append("missing density: a manifest was written anyway")

            # --allow-missing-density: density OMITTED (never features:0),
            # feature layers keep their explicit features:0 entries.
            out2 = tmp / "out-allowed"
            merge.main([*base, "--out", str(out2), "--allow-missing-density"])
            written = json.loads((out2 / "manifest.json").read_text())
            if "density" in written["layers"]:
                failures.append(
                    f"--allow-missing-density: density must be OMITTED, got "
                    f"{written['layers']['density']}")
            elif written.get("partial") is not True:
                failures.append(
                    "--allow-missing-density: an incomplete layer table must "
                    "stamp partial: true")
            else:
                print("  ok  --allow-missing-density omits density and stamps partial")
            if written["layers"].get("park") != {"features": 0}:
                failures.append(
                    "feature layers empty in every shard must keep explicit "
                    f"features: 0, got {written['layers'].get('park')}")
            else:
                print("  ok  empty feature layers keep features: 0")
            if written.get("planet_timestamp") != shard_ts:
                failures.append(
                    f"full merge: planet_timestamp should be the shard's "
                    f"{shard_ts}, got {written.get('planet_timestamp')}")

            # --only merge-into: stale keys dropped, timestamp = min, cell_deg
            # must match.
            def existing_manifest(out: Path, ts: str, cell_deg: float) -> None:
                out.mkdir(parents=True, exist_ok=True)
                (out / "manifest.json").write_text(json.dumps({
                    "version": 1, "admin_source": "overture",
                    "cell_deg": cell_deg, "planet_timestamp": ts,
                    "layers": {
                        "park": {"features": 7, "path": "park.old.fgb"},
                        "retired_layer": {"features": 3, "path": "retired.fgb"},
                    },
                }), encoding="utf-8")

            out3 = tmp / "out-only-older"
            existing_manifest(out3, "2026-01-01T00:00:00Z", cell)
            merge.main([*base, "--out", str(out3), "--only", "park"])
            written = json.loads((out3 / "manifest.json").read_text())
            if "retired_layer" in written["layers"]:
                failures.append(
                    "--only merge-into carried forward a key no longer in the "
                    "layer table (retired_layer)")
            else:
                print("  ok  --only drops stale manifest keys")
            if written.get("planet_timestamp") != "2026-01-01T00:00:00Z":
                failures.append(
                    "--only merge-into: planet_timestamp must be the OLDEST of "
                    "existing and this run's (2026-01-01), got "
                    f"{written.get('planet_timestamp')}")
            else:
                print("  ok  --only keeps the older existing planet_timestamp")

            out4 = tmp / "out-only-newer"
            existing_manifest(out4, "2026-12-01T00:00:00Z", cell)
            merge.main([*base, "--out", str(out4), "--only", "park"])
            written = json.loads((out4 / "manifest.json").read_text())
            if written.get("planet_timestamp") != shard_ts:
                failures.append(
                    "--only merge-into: a NEWER existing timestamp must lose to "
                    f"this run's older {shard_ts}, got "
                    f"{written.get('planet_timestamp')}")
            else:
                print("  ok  --only takes this run's older shard timestamp")

            out5 = tmp / "out-cell-mismatch"
            existing_manifest(out5, "2026-01-01T00:00:00Z", cell * 2)
            try:
                merge.main([*base, "--out", str(out5), "--only", "park"])
            except SystemExit as exc:
                if "cell_deg" in str(exc):
                    print("  ok  --only refuses a cell_deg mismatch")
                else:
                    failures.append(f"cell_deg mismatch: wrong error: {exc}")
            else:
                failures.append(
                    "--only merged into a manifest with a DIFFERENT cell_deg")
            # --transit is required on exactly the runs --admin is: without it a
            # full merge would publish a world with no OSM fallback tier.
            out6 = tmp / "out-no-transit"
            try:
                merge.main(["--shards", str(shards), "--admin", str(admin),
                            "--work", str(tmp / "work6"), "--out", str(out6),
                            "--allow-missing-density"])
            except SystemExit as exc:
                if "--transit" in str(exc):
                    print("  ok  a full merge without --transit is refused by name")
                else:
                    failures.append(f"missing --transit: wrong error: {exc}")
            else:
                failures.append("a full merge published without a transit_route "
                                "layer")

            # When placed it is listed with a path: presence is the capability signal.
            out7 = tmp / "out-with-transit"
            merge.main([*base, "--out", str(out7), "--allow-missing-density"])
            written = json.loads((out7 / "manifest.json").read_text())
            entry = written["layers"].get("transit_route")
            if not isinstance(entry, dict) or "path" not in entry:
                failures.append(
                    f"a full merge must list transit_route with a path, got {entry}")
            else:
                print("  ok  transit_route is placed and listed with a path")
    finally:
        merge.place_admin = real_place_admin
        merge.place_transit = real_place_transit


def check_cover(cover, failures: list[str]) -> None:
    """
    cover.py's fine-membership rule: a region is a member when its residual still
    contains land no member already covers. The earlier proxies ("contains no other
    region", "at least 70% uncovered") both shipped holes. The fixture is built so
    one extra region flips the continent in or out.
    """
    print("\n=== cover.py fine membership ===")
    from shapely.geometry import box, mapping, Point  # noqa: PLC0415

    # Land: a mainland, an island, and a far archipelago only the continent reaches.
    land = [box(0, 0, 100, 50), box(0, 60, 10, 70), box(70, 60, 72, 62)]
    land_mask = (land, cover.STRtree(land))

    base = {
        "continent": box(0, 0, 100, 100),
        "country-a": box(0, 0, 50, 50),
        "quarter-sw": box(0, 0, 25, 25), "quarter-se": box(25, 0, 50, 25),
        "quarter-nw": box(0, 25, 25, 50), "quarter-ne": box(25, 25, 50, 50),
        "country-b": box(50, 0, 100, 50),
        "enclave": box(60, 10, 62, 12),
        "island": box(0, 60, 10, 70),
    }
    def regions_for(shapes):
        return [cover.Region(rid, f"https://example.invalid/{rid}.osm.pbf", geom)
                for rid, geom in shapes.items()]

    # ── the archipelago has no extract of its own: the continent is its ONLY source
    members, assigned, uncovered = cover.compute_fine(regions_for(base), land_mask)
    got = {m.id for m in members}
    expected = {"quarter-sw", "quarter-se", "quarter-nw", "quarter-ne",
                "country-b", "enclave", "island", "continent"}
    if got == expected:
        print("  ok  a region is kept when it is the only source for land")
    else:
        failures.append(f"cover: expected {sorted(expected)}, got {sorted(got)}")
    if "country-b" in got:
        print("  ok  a region whose only smaller member is an enclave stays in")
    else:
        failures.append("cover: the enclave parent was dropped — the leaf bug is back")
    if "country-a" not in got:
        print("  ok  a region its own sub-regions already cover is dropped")
    else:
        failures.append("cover: a fully subdivided region was kept")
    if uncovered.area <= cover.LAND_EPSILON_DEG2:
        print(f"  ok  no land left over ({uncovered.area:.6f} deg²)")
    else:
        failures.append(f"cover: {uncovered.area:.4f} deg² of land uncovered")

    # ── give the archipelago its own extract and the continent must drop out
    with_arch = dict(base, **{"archipelago": box(69.5, 59.5, 72.5, 62.5)})
    got2 = {m.id for m in cover.compute_fine(regions_for(with_arch), land_mask)[0]}
    if "archipelago" in got2 and "continent" not in got2:
        print("  ok  and drops out as soon as a smaller region covers that land")
    else:
        failures.append(
            f"cover: the continent did not yield to the archipelago: {sorted(got2)}")

    # Members must partition, not overlap (--clip-region's whole purpose).
    overlap, ids = 0.0, [m.id for m in members]
    for i, a in enumerate(ids):
        for b in ids[i + 1:]:
            overlap += assigned[a].intersection(assigned[b]).area
    if overlap < 1e-9:
        print(f"  ok  assigned geometries pairwise disjoint (overlap {overlap:g})")
    else:
        failures.append(f"cover: assigned geometries overlap by {overlap:g} deg²")

    for label, lon, lat, want in (("inside the enclave", 61.0, 11.0, "enclave"),
                                  ("in the enclave's parent", 80.0, 25.0, "country-b"),
                                  ("in a subdivided parent", 10.0, 10.0, "quarter-sw"),
                                  ("on the far archipelago", 71.0, 61.0, "continent")):
        owners = [m.id for m in members if assigned[m.id].contains(Point(lon, lat))]
        if owners == [want]:
            print(f"  ok  a point {label} -> {want}")
        else:
            failures.append(f"cover: point {label} -> {owners}, want [{want}]")

    # ── the two guards, through main(), network and land mask stubbed. Both must
    # refuse before writing: the next density build reads cover-geometries/.
    real_fetch, real_fill, real_land = cover.fetch_index, cover.fill_sizes, cover.load_land

    def run_main(shapes, extra=(), fat=None, blind=False):
        index = {"features": [
            {"properties": {"id": rid,
                            "urls": {"pbf": f"https://example.invalid/{rid}.osm.pbf"}},
             "geometry": mapping(geom)} for rid, geom in shapes.items()]}
        cover.fetch_index = lambda url: (index, "test")
        cover.load_land = lambda *a, **k: land_mask
        cover.fill_sizes = lambda regions_, workers: [
            setattr(r, "est_bytes", cover.MAX_FINE_BYTES + 1 if r.id == fat else 1000)
            for r in regions_]
        saved = cover.land_area
        if blind:
            # A rule that sees no land keeps nothing; every piece must then show
            # up in the assertion, without touching the check's own threshold.
            cover.land_area = lambda geom, land: 0.0
        try:
            with tempfile.TemporaryDirectory() as tmp:
                out, geoms_dir = Path(tmp) / "shards.json", Path(tmp) / "cover-geometries"
                args = ["--out", str(out), "--geometries-dir", str(geoms_dir)] + list(extra)
                try:
                    result = cover.main(args)
                except SystemExit as exc:
                    result = exc
                return result, (out.exists(), geoms_dir.exists())
        finally:
            cover.land_area = saved

    try:
        # A rule that keeps too few regions must be caught, not shipped.
        outcome, wrote = run_main(with_arch, blind=True)
        if isinstance(outcome, SystemExit) and "belong to no density shard" in str(outcome):
            print("  ok  land belonging to no density shard is a hard error")
        else:
            failures.append(f"cover: uncovered-land assertion did not fire: {outcome!r}")
        if any(wrote):
            failures.append("cover: the uncovered-land assertion wrote before refusing")

        # The archipelago's only source too big to build: its land must surface as
        # uncovered, not as an oversized shard.
        outcome, wrote = run_main(base, fat="continent")
        if isinstance(outcome, SystemExit) and "belong to no density shard" in str(outcome):
            print("  ok  land whose only source is unbuildable is reported, not shipped")
        else:
            failures.append(f"cover: unbuildable-source case did not refuse: {outcome!r}")
        if any(wrote):
            failures.append("cover: refused after writing")

        outcome, wrote = run_main(with_arch)
        if outcome == 0 and all(wrote):
            print("  ok  a clean cover publishes, and writes both outputs")
        else:
            failures.append(f"cover: a clean cover did not publish: {outcome!r} {wrote}")
    finally:
        cover.fetch_index, cover.fill_sizes, cover.load_land = \
            real_fetch, real_fill, real_land


def main() -> int:
    build = load_build()
    failures: list[str] = []

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        bindir = tmp / "bin"
        bindir.mkdir()
        stub = bindir / "pyosmium-up-to-date"
        stub.write_text(STUB)
        stub.chmod(stub.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)

        ts_file = tmp / "ts.txt"
        plan_file = tmp / "plan.json"
        planet = tmp / "planet.osm.pbf"
        planet.write_bytes(b"\0" * 4096)   # never parsed; the stub does not read it

        os.environ["STUB_TS"] = str(ts_file)
        os.environ["STUB_PLAN"] = str(plan_file)
        os.environ["PATH"] = f"{bindir}{os.pathsep}{os.environ['PATH']}"

        # The progress guard reads this; point it at whatever the stub last claimed.
        build.planet_timestamp = lambda _p: (
            ts_file.read_text().strip() if ts_file.exists() else None)

        def scenario(name, steps, *, want_changed, want_calls,
                     start="2026-07-20T00:00:00Z"):
            ts_file.write_text(start)
            plan_file.write_text(json.dumps({"calls": 0, "steps": steps}))
            print(f"\n=== {name} ===")
            changed = build.stage_update_planet(
                planet, no_update=False, freshly_downloaded=False)
            calls = json.loads(plan_file.read_text())["calls"]
            print(f"  -> changed={changed}, updater invoked {calls}x")
            if changed is not want_changed or calls != want_calls:
                failures.append(
                    f"{name}: expected changed={want_changed} calls={want_calls}, "
                    f"got changed={changed} calls={calls}")

        # A — the normal weekly case: two --size-limited passes, then current.
        scenario("partial, partial, done (rc 1,1,0)", [
            {"rc": 1, "ts": "2026-07-23T00:00:00Z"},
            {"rc": 1, "ts": "2026-07-26T00:00:00Z"},
            {"rc": 0, "ts": "2026-08-01T00:00:00Z"},
        ], want_changed=True, want_calls=3)

        # B — the one that matters: rc 1 forever, no progress. Must stop at one call.
        scenario("stuck: rc 1 without advancing", [{"rc": 1, "ts": None}],
                 want_changed=False, want_calls=1)

        # C — a real error is not retried either.
        scenario("hard failure (rc 2)", [{"rc": 2, "ts": None}],
                 want_changed=False, want_calls=1)

        # D — nothing to do: report unchanged so downstream stages keep their caches.
        scenario("already current (rc 0, no change)", [{"rc": 0, "ts": None}],
                 want_changed=False, want_calls=1)

        # E — opt-outs never invoke the updater at all.
        for label, kwargs in (("--no-update", {"no_update": True, "freshly_downloaded": False}),
                              ("fresh download", {"no_update": False, "freshly_downloaded": True})):
            ts_file.write_text("2026-07-20T00:00:00Z")
            plan_file.write_text(json.dumps({"calls": 0, "steps": [{"rc": 0, "ts": None}]}))
            print(f"\n=== skipped: {label} ===")
            changed = build.stage_update_planet(planet, **kwargs)
            calls = json.loads(plan_file.read_text())["calls"]
            print(f"  -> changed={changed}, updater invoked {calls}x")
            if changed is not False or calls != 0:
                failures.append(f"{label}: expected no invocation, got {calls}")

    def guarded(name, fn, *args) -> None:
        """A throw in one of the newer checks is a named failure; the rest still run."""
        try:
            fn(*args)
        except (Exception, SystemExit) as exc:  # noqa: BLE001
            failures.append(f"{name} threw {type(exc).__name__}: {exc}")

    merge = load_module("merge")

    check_where_rewriter(build, failures)
    check_geometry_classes(build, failures)
    guarded("extra_tags scoping", check_extra_tags_scoping, build, merge, failures)
    guarded("export_layer wiring", check_export_layer_wiring, build, failures)
    check_density_clip(build, failures)
    check_density_cache(build, failures)
    guarded("stage-1 filter cache", check_filter_cache, build, failures)
    guarded("shard table stamp", check_table_stamp, build, failures)

    # build-transit.py defers osmium to function bodies: assembly is pure data.
    check_route_assembly(load_module("build-transit"), failures)

    check_merge_discovery(merge, failures)
    check_merge_manifest(merge, failures)

    check_cover(load_module("cover"), failures)

    print()
    if failures:
        for f in failures:
            print(f"  FAIL  {f}")
        print(f"{len(failures)} failed")
        return 1
    print("update loop, where-rewriter, geometry classes, extra_tags scoping, export_layer "
          "wiring, density clip + cache, stage-1 filter cache, shard table stamp + merge-plan refusal, "
          "transit route assembly, merge discovery/manifest rules, and the fine cover "
          "behaved as intended")
    return 0


if __name__ == "__main__":
    sys.exit(main())
