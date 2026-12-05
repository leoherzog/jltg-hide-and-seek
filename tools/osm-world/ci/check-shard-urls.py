#!/usr/bin/env python3
"""
tools/osm-world/ci/check-shard-urls.py — check shards.json's download URLs against
Geofabrik's live index before a shard wave spends hours on them.

shards.json is a committed cover.py output, and cover.py copies each region's
`urls.pbf` out of Geofabrik's index-v1.json. Geofabrik moves those URLs: in late 2026
every extract moved into a folder named after itself (europe/andorra-latest.osm.pbf
became europe/andorra/andorra-latest.osm.pbf). Most old paths 301 to the new ones, but
not all (us/us-virgin-islands 404'd), and a 404 only surfaced when its shard's batch
reached it, hours into the 2026-12-04 world-rebuild. Retrying cannot fix a moved URL.

This compares every shard's `pbf_url` with the index's `urls.pbf` for the same id, and
its `md5_url` with that URL plus ".md5" (cover.py's rule), and exits 1 on any drift:

    python3 tools/osm-world/ci/check-shard-urls.py          # check (CI setup jobs)
    python3 tools/osm-world/ci/check-shard-urls.py --fix    # rewrite drifted URLs

`--fix` changes only `pbf_url`/`md5_url` and writes the file back in cover.py's
format, so the diff is exactly the moved URLs; shard membership, `est_bytes` and
`generated_from` stay as cover.py left them. An id the index no longer lists cannot
be fixed here: Geofabrik dropped or split that region, and cover.py must re-run.

Geofabrik refuses connections from some Actions runners for hours at a time (the
2026-12-04 rebuild lost 23 shard jobs that way). An index that cannot be fetched is a
warning and exit 0, never a failure: this check must not turn one blocked setup
runner into a lost shard wave. `--fix` has nothing to write without the index, so it
fails instead.

Uses `index-v1-nogeom.json` (~0.5 MB; same ids and urls as index-v1.json without the
polygons). Stdlib only, so a bare `python3` on the runner can run it without `uv`.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

INDEX_URL = "https://download.geofabrik.de/index-v1-nogeom.json"
KINDS = ("coarse", "fine")
SHOWN = 10  # mismatches printed per class; the count is always exact


def annotate(level: str, msg: str) -> None:
    """A GitHub annotation under Actions, a plain prefixed line elsewhere."""
    if os.environ.get("GITHUB_ACTIONS") == "true":
        # Annotation text ends at the first newline; send the rest as plain lines.
        head, _, rest = msg.partition("\n")
        print(f"::{level}::{head}", flush=True)
        if rest:
            print(rest, flush=True)
    else:
        print(f"{level}: {msg}", file=sys.stderr, flush=True)


def fetch_index(url: str, attempts: int) -> dict | None:
    """The parsed index, or None once every attempt has failed.

    Backoff doubles from 15 s, so four attempts span ~2 min: long enough to ride out
    a hiccup, short enough that a setup job on a blocked runner moves on.
    """
    delay = 15
    for attempt in range(1, attempts + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "check-shard-urls"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                return json.load(resp)
        except Exception as exc:  # network, HTTP and JSON errors all mean "no index"
            print(f"index fetch {attempt}/{attempts} failed: {exc}", file=sys.stderr,
                  flush=True)
            if attempt < attempts:
                time.sleep(delay)
                delay *= 2
    return None


def index_urls(index: dict) -> dict[str, str]:
    """id -> urls.pbf for every index region that has one."""
    out: dict[str, str] = {}
    for feature in index.get("features") or []:
        props = feature.get("properties") or {}
        pbf = (props.get("urls") or {}).get("pbf")
        if props.get("id") and pbf:
            out[props["id"]] = pbf
    return out


def compare(shards: dict, urls: dict[str, str]) -> tuple[list, list, int]:
    """(moved, gone, total). moved: (kind, entry, new_pbf); gone: (kind, id)."""
    moved: list = []
    gone: list = []
    total = 0
    for kind in KINDS:
        for entry in shards.get(kind) or []:
            total += 1
            new = urls.get(entry["id"])
            if new is None:
                gone.append((kind, entry["id"]))
            elif entry.get("pbf_url") != new or entry.get("md5_url") != new + ".md5":
                moved.append((kind, entry, new))
    return moved, gone, total


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--shards-json", type=Path,
                        default=Path(__file__).resolve().parent.parent / "shards.json",
                        help="default: tools/osm-world/shards.json")
    parser.add_argument("--index", type=Path, default=None,
                        help="read a local index-v1(-nogeom).json instead of fetching one")
    parser.add_argument("--index-url", default=INDEX_URL)
    parser.add_argument("--attempts", type=int, default=4,
                        help="index fetch attempts before giving up (default 4)")
    parser.add_argument("--fix", action="store_true",
                        help="rewrite drifted pbf_url/md5_url in place")
    args = parser.parse_args(argv)

    try:
        shards = json.loads(args.shards_json.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        annotate("error", f"cannot read {args.shards_json}: {exc}")
        return 2

    if args.index is not None:
        index = json.loads(args.index.read_text(encoding="utf-8"))
    else:
        index = fetch_index(args.index_url, args.attempts)
    if index is None:
        if args.fix:
            annotate("error", f"could not fetch {args.index_url}; nothing to fix from")
            return 1
        annotate("warning",
                 f"could not fetch {args.index_url} after {args.attempts} attempts; "
                 "shard URLs NOT checked against Geofabrik (a moved URL will fail its "
                 "shard instead)")
        return 0

    urls = index_urls(index)
    if not urls:
        annotate("error", "Geofabrik's index lists no regions with a pbf URL; refusing "
                          "to judge shards.json against it")
        return 1

    moved, gone, total = compare(shards, urls)
    if not moved and not gone:
        print(f"all {total} shard URLs in {args.shards_json.name} match Geofabrik's index")
        return 0

    if args.fix and moved:
        for _kind, entry, new in moved:
            entry["pbf_url"], entry["md5_url"] = new, new + ".md5"
        # cover.py's own format, so the diff is exactly the moved URL lines.
        args.shards_json.write_text(json.dumps(shards, indent=2) + "\n", encoding="utf-8")
        print(f"rewrote {len(moved)} of {total} shard URLs in {args.shards_json}; "
              "review the diff and commit it")

    if moved and not args.fix:
        # Name the field that drifted: an md5-only drift would otherwise print the
        # same pbf URL twice.
        lines = [f"  {kind}/{entry['id']}: {entry.get('pbf_url')}\n    now {new}"
                 if entry.get("pbf_url") != new else
                 f"  {kind}/{entry['id']}: md5_url {entry.get('md5_url')}\n"
                 f"    should be {new}.md5"
                 for kind, entry, new in moved[:SHOWN]]
        more = f"\n  … and {len(moved) - SHOWN} more" if len(moved) > SHOWN else ""
        annotate("error",
                 f"{len(moved)} of {total} shard URLs in shards.json no longer match "
                 "Geofabrik's index. Fix: python3 tools/osm-world/ci/check-shard-urls.py "
                 "--fix, then commit shards.json\n" + "\n".join(lines) + more)
    if gone:
        ids = ", ".join(f"{kind}/{i}" for kind, i in gone[:SHOWN])
        more = f" … and {len(gone) - SHOWN} more" if len(gone) > SHOWN else ""
        annotate("error",
                 f"{len(gone)} shard id(s) are no longer in Geofabrik's index: {ids}{more}. "
                 "Geofabrik dropped or split the region; re-run cover.py and commit "
                 "shards.json and cover-geometries/ together")
    return 1 if gone or (moved and not args.fix) else 0


if __name__ == "__main__":
    sys.exit(main())
