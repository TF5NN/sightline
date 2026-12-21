#!/usr/bin/env python3
"""
Download official Icelandic place names (IS 50V Örnefni, CC BY 4.0) from
Náttúrufræðistofnun's WFS (gis.natt.is) and build first-letter TSV shards
under data/places/ for Sightline's client-side search.

Source: IS 50V Örnefni (v_ornefni_klasi), Náttúrufræðistofnun / formerly LMÍ.
License: Creative Commons Attribution 4.0 International (CC BY 4.0).

Usage:
  python3 tools/make_places.py [output_dir]
"""

import csv
import io
import json
import os
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from collections import defaultdict

WFS_URL = "https://gis.natt.is/geoserver/IS_50V/wfs"
TYPE_NAME = "IS_50V:v_ornefni_klasi"
PAGE_SIZE = 20000
POINT_RE = re.compile(r"POINT\s*\(\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)")

FOLD_MAP = str.maketrans({
    "á": "a", "é": "e", "í": "i", "ó": "o", "ú": "u", "ý": "y",
    "ö": "o", "ð": "d", "æ": "ae", "þ": "th",
    "à": "a", "è": "e", "ì": "i", "ò": "o", "ù": "u",
    "ä": "a", "ë": "e", "ï": "i", "ü": "u", "å": "a", "ø": "o",
})


def fold(text: str) -> str:
    s = unicodedata.normalize("NFC", text).strip().lower().translate(FOLD_MAP)
    return s


def shard_key(text: str) -> str:
    f = fold(text)
    if f and "a" <= f[0] <= "z":
        return f[0]
    return "_"


def fetch_page(start_index: int) -> str:
    params = urllib.parse.urlencode({
        "service": "WFS",
        "version": "2.0.0",
        "request": "GetFeature",
        "typeNames": TYPE_NAME,
        "srsName": "EPSG:4326",
        "propertyName": "id,ornefni,nafnberi,birtingarkvardi,tvinefni,tilvist,gagnasafn,geom",
        "sortBy": "id A",
        "startIndex": start_index,
        "count": PAGE_SIZE,
        "outputFormat": "csv",
    })
    url = f"{WFS_URL}?{params}"
    req = urllib.request.Request(url, headers={"User-Agent": "Sightline-places-builder/1.0 (https://github.com/TF5NN/sightline)"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                return resp.read().decode("utf-8")
        except Exception as err:
            if attempt == 2:
                raise
            print(f"  retrying startIndex={start_index} after error: {err}", file=sys.stderr)
            time.sleep(2 * (attempt + 1))
    raise RuntimeError("unreachable")


def clean_field(value: str) -> str:
    return " ".join((value or "").replace("\t", " ").replace("\r", " ").replace("\n", " ").split())


def main() -> None:
    out_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join("data", "places")
    os.makedirs(out_dir, exist_ok=True)

    shards: dict[str, list[tuple[str, float, float, str, int]]] = defaultdict(list)
    seen: set[tuple[str, int, int]] = set()
    edition = ""
    raw_rows = 0
    skipped_inactive = 0

    start = 0
    while True:
        print(f"Fetching {TYPE_NAME} startIndex={start}...", flush=True)
        body = fetch_page(start)
        reader = csv.DictReader(io.StringIO(body))
        page_count = 0
        for row in reader:
            page_count += 1
            raw_rows += 1
            if not edition and row.get("gagnasafn"):
                edition = clean_field(row["gagnasafn"])
            tilvist = clean_field(row.get("tilvist", ""))
            if tilvist and tilvist.lower() not in ("er til", ""):
                skipped_inactive += 1
                continue
            name = clean_field(row.get("ornefni", ""))
            if not name:
                continue
            m = POINT_RE.search(row.get("geom", ""))
            if not m:
                continue
            lon = float(m.group(1))
            lat = float(m.group(2))
            if not (62.5 <= lat <= 67.5 and -26.0 <= lon <= -12.0):
                continue
            kind = clean_field(row.get("nafnberi", ""))
            try:
                scale = int(float(row.get("birtingarkvardi") or 10))
            except ValueError:
                scale = 10

            # Include primary name and any alternate name (tvinefni)
            names = [name]
            alt = clean_field(row.get("tvinefni", ""))
            if alt:
                for part in re.split(r"[,;/]", alt):
                    p = clean_field(part)
                    if p and fold(p) != fold(name):
                        names.append(p)

            lat_cell = round(lat * 200)  # ~500 m dedup cell
            lon_cell = round(lon * 200)
            for idx, nm in enumerate(names):
                key = (fold(nm), lat_cell, lon_cell)
                if key in seen:
                    continue
                seen.add(key)
                # Primary name keeps its scale; alternate name uses same coords/kind
                label = nm if idx == 0 else f"{nm} ({name})"
                shards[shard_key(nm)].append((label, round(lat, 4), round(lon, 4), kind, scale))

        print(f"  got {page_count} rows (unique entries so far: {len(seen)})", flush=True)
        if page_count < PAGE_SIZE:
            break
        start += PAGE_SIZE

    # Sort each shard by prominence (largest birtingarkvardi first), then alphabetically.
    # That puts major towns/mountains at the top before any client-side sorting.
    total_entries = 0
    total_bytes = 0
    shard_counts = {}
    for k in sorted(shards.keys()):
        items = shards[k]
        items.sort(key=lambda r: (-r[4], fold(r[0])))
        path = os.path.join(out_dir, f"{k}.tsv")
        lines = [f"{nm}\t{lat:.4f}\t{lon:.4f}\t{kind}\t{scale}\n" for nm, lat, lon, kind, scale in items]
        data = "".join(lines).encode("utf-8")
        with open(path, "wb") as fh:
            fh.write(data)
        shard_counts[k] = len(items)
        total_entries += len(items)
        total_bytes += len(data)

    meta = {
        "source": "IS 50V Örnefni, Náttúrufræðistofnun (formerly Landmælingar Íslands)",
        "edition": edition or "IS 50V",
        "license": "CC BY 4.0",
        "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
        "sourceUrl": "https://www.natt.is/",
        "entries": total_entries,
        "shards": shard_counts,
    }
    with open(os.path.join(out_dir, "meta.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=2)
        fh.write("\n")

    print(
        f"Wrote {total_entries} entries across {len(shards)} shards to {out_dir} "
        f"({total_bytes / 1e6:.2f} MB uncompressed; skipped {skipped_inactive} non-extant from {raw_rows} rows).",
        flush=True,
    )


if __name__ == "__main__":
    main()
