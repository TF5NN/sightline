#!/usr/bin/env python3
"""
Download official Icelandic place names (IS 50V Örnefni, CC BY 4.0) from
Náttúrufræðistofnun's WFS (gis.natt.is) and build first-letter TSV shards
under data/places/ for Sightline's client-side search.

Mountain, peak, hill and ridge polygons are snapped from their geometric base
centroid to their actual summit using:
  1. Official surveyed elevation points (IS_50V:haedarpunktar, CC BY 4.0), and
  2. Optionally the 40 m ArcticDEM near layer from TF5NN/terrain (CC BY 4.0)
     for mountains without a surveyed point (or where a clearly higher peak
     stands inside the polygon).

Sources:
  - IS 50V Örnefni & Hæðarpunktar, Náttúrufræðistofnun (formerly LMÍ), CC BY 4.0.
  - ArcticDEM v4.1 (via TF5NN/terrain near 40 m layer), Polar Geospatial Center, CC BY 4.0.

Usage:
  python3 tools/make_places.py [output_dir] [--terrain-dir /path/to/terrain/v1]
"""

import argparse
import base64
import csv
import gzip
import io
import json
import math
import os
import re
import struct
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from collections import defaultdict

WFS_URL = "https://gis.natt.is/geoserver/IS_50V/wfs"
KLASI_TYPE = "IS_50V:v_ornefni_klasi"
FLAKAR_TYPE = "IS_50V:ornefni_flakar"
HAED_TYPE = "IS_50V:haedarpunktar"
PAGE_SIZE = 20000

POINT_RE = re.compile(r"POINT\s*\(\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)")

# Topographic feature words whose polygon represents a high point / summit rather than a valley or plain.
SUMMIT_KINDS = {
    "fjall", "fell", "tindur", "hnúkur", "hnjúkur", "hæð", "hóll", "borg",
    "hryggur", "ás", "kollur", "horn", "núpur", "múli", "bunga", "dyngja",
    "stapi", "drangur", "höfði",
}

FOLD_MAP = str.maketrans({
    "á": "a", "é": "e", "í": "i", "ó": "o", "ú": "u", "ý": "y",
    "ö": "o", "ð": "d", "æ": "ae", "þ": "th",
    "à": "a", "è": "e", "ì": "i", "ò": "o", "ù": "u",
    "ä": "a", "ë": "e", "ï": "i", "ü": "u", "å": "a", "ø": "o",
})

# --- EPSG:3413 Polar Stereographic North (matches js/projection.js to < 1 mm) ---
WGS84_A = 6378137.0
WGS84_F = 1.0 / 298.257223563
WGS84_E2 = 2.0 * WGS84_F - WGS84_F * WGS84_F
WGS84_E = math.sqrt(WGS84_E2)
TRUE_SCALE_LAT = math.radians(70.0)
CENTRAL_MERIDIAN = -45.0


def _t_factor(phi: float) -> float:
    s = math.sin(phi)
    return math.tan(math.pi / 4.0 - phi / 2.0) / (((1.0 - WGS84_E * s) / (1.0 + WGS84_E * s)) ** (WGS84_E / 2.0))


M_C = math.cos(TRUE_SCALE_LAT) / math.sqrt(1.0 - WGS84_E2 * (math.sin(TRUE_SCALE_LAT) ** 2))
T_C = _t_factor(TRUE_SCALE_LAT)


def to_grid(lat: float, lon: float) -> tuple[float, float]:
    rho = (WGS84_A * M_C * _t_factor(math.radians(lat))) / T_C
    lam = math.radians(lon - CENTRAL_MERIDIAN)
    return rho * math.sin(lam), -rho * math.cos(lam)


def from_grid(x: float, y: float) -> tuple[float, float]:
    rho = math.hypot(x, y)
    lon = CENTRAL_MERIDIAN + math.degrees(math.atan2(x, -y))
    t = rho * T_C / (WGS84_A * M_C)
    phi = math.pi / 2.0 - 2.0 * math.atan(t)
    for _ in range(6):
        s = math.sin(phi)
        phi = math.pi / 2.0 - 2.0 * math.atan(t * (((1.0 - WGS84_E * s) / (1.0 + WGS84_E * s)) ** (WGS84_E / 2.0)))
    return math.degrees(phi), lon


# Self-check projection round-trip accuracy at import time.
_gx, _gy = to_grid(63.4406, -19.0079)
_rlat, _rlon = from_grid(_gx, _gy)
assert abs(_rlat - 63.4406) < 1e-8 and abs(_rlon - -19.0079) < 1e-8


def fold(text: str) -> str:
    return unicodedata.normalize("NFC", text).strip().lower().translate(FOLD_MAP)


def shard_key(text: str) -> str:
    f = fold(text)
    return f[0] if f and "a" <= f[0] <= "z" else "_"


def clean_field(value: str) -> str:
    return " ".join((value or "").replace("\t", " ").replace("\r", " ").replace("\n", " ").split())


def wfs_csv(params: dict) -> str:
    query = urllib.parse.urlencode({
        "service": "WFS",
        "version": "2.0.0",
        "request": "GetFeature",
        "srsName": "EPSG:4326",
        "outputFormat": "csv",
        **params,
    })
    url = f"{WFS_URL}?{query}"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Sightline-places-builder/1.0 (https://github.com/TF5NN/sightline)"},
    )
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                return resp.read().decode("utf-8")
        except Exception as err:
            if attempt == 2:
                raise
            print(f"  retrying {params.get('typeNames')} after error: {err}", file=sys.stderr)
            time.sleep(2 * (attempt + 1))
    raise RuntimeError("unreachable")


def parse_polygon_rings(wkt: str) -> list[list[tuple[float, float]]]:
    """Extract outer coordinate rings [(lon, lat), ...] from a WKT POLYGON or MULTIPOLYGON."""
    if not wkt:
        return []
    rings: list[list[tuple[float, float]]] = []
    # Match each inner "(lon lat, lon lat, ...)" coordinate list; keep outer rings (first per polygon).
    # For MULTIPOLYGON (((outer),(hole)), ((outer2))): split on ")), ((" for parts, take first ring of each part.
    s = wkt.strip()
    if s.startswith("MULTIPOLYGON"):
        body = s[s.find("(((") + 3 : s.rfind(")))")]
        parts = re.split(r"\)\)\s*,\s*\(\(", body)
    elif s.startswith("POLYGON"):
        body = s[s.find("((") + 2 : s.rfind("))")]
        parts = [body]
    else:
        return []
    for part in parts:
        # Take the outer ring (before any "), (" hole separator).
        outer = re.split(r"\)\s*,\s*\(", part)[0]
        ring: list[tuple[float, float]] = []
        for pair in outer.split(","):
            toks = pair.strip().split()
            if len(toks) >= 2:
                ring.append((float(toks[0]), float(toks[1])))
        if len(ring) >= 3:
            rings.append(ring)
    return rings


def point_in_ring(x: float, y: float, ring: list[tuple[float, float]]) -> bool:
    inside = False
    n = len(ring)
    x1, y1 = ring[n - 1]
    for i in range(n):
        x2, y2 = ring[i]
        if (y1 > y) != (y2 > y):
            x_int = x1 + (y - y1) * (x2 - x1) / (y2 - y1)
            if x < x_int:
                inside = not inside
        x1, y1 = x2, y2
    return inside


def point_in_rings(x: float, y: float, rings: list[list[tuple[float, float]]]) -> bool:
    return any(point_in_ring(x, y, r) for r in rings)


class NearTerrain:
    """Reads local TF5NN/terrain v1/near (40 m cells, 2 m height steps) tiles."""

    def __init__(self, terrain_dir: str):
        self.dir = terrain_dir
        with open(os.path.join(terrain_dir, "manifest.json"), "r", encoding="utf-8") as fh:
            manifest = json.load(fh)
        self.x0 = manifest["x0"]
        self.y0 = manifest["y0"]
        near = manifest["layers"]["near"]
        self.cell = near["cellMetres"]
        self.per = near["cellsPerTile"]
        self.step = near["heightStepMetres"]
        self.tile_cols = near["tileCols"]
        self.tile_rows = near["tileRows"]
        self.bits = base64.b64decode(near["tiles"])
        self.cache: dict[tuple[int, int], list[int] | None] = {}

    def _tile(self, ty: int, tx: int) -> list[int] | None:
        if tx < 0 or ty < 0 or tx >= self.tile_cols or ty >= self.tile_rows:
            return None
        key = (ty, tx)
        if key in self.cache:
            return self.cache[key]
        idx = ty * self.tile_cols + tx
        if not ((self.bits[idx >> 3] >> (idx & 7)) & 1):
            self.cache[key] = None
            return None
        path = os.path.join(self.dir, "near", f"{ty}_{tx}.bin.gz")
        if not os.path.exists(path):
            self.cache[key] = None
            return None
        with gzip.open(path, "rb") as fh:
            raw = fh.read()
        vals = struct.unpack(f"<{len(raw) // 2}H", raw)
        out = [0] * len(vals)
        prev = 0
        per = self.per
        step = self.step
        for i, v in enumerate(vals):
            prev = v if (i % per == 0) else ((prev + v) & 0xFFFF)
            out[i] = prev * step
        self.cache[key] = out
        return out

    def highest_in_polygon(
        self,
        rings_ll: list[list[tuple[float, float]]],
        centroid_ll: tuple[float, float],
    ) -> tuple[float, float, float] | None:
        """Return (elev_m, lat, lon) of the highest 40 m cell inside the polygon, or None."""
        # Project polygon rings to EPSG:3413 once so the grid scan is pure planar math.
        rings_xy = [[to_grid(lat, lon) for lon, lat in r] for r in rings_ll]
        xs = [p[0] for r in rings_xy for p in r]
        ys = [p[1] for r in rings_xy for p in r]
        min_x, max_x = min(xs), max(xs)
        min_y, max_y = min(ys), max(ys)

        c0x = int((min_x - self.x0) // self.cell)
        c1x = int((max_x - self.x0) // self.cell)
        c0y = int((min_y - self.y0) // self.cell)
        c1y = int((max_y - self.y0) // self.cell)
        # Keep huge mountain ranges snappy (~120 m stride above 12 km across).
        span = max(c1x - c0x + 1, c1y - c0y + 1)
        stride = 1 if span <= 150 else (2 if span <= 350 else 4)

        cx_ref, cy_ref = to_grid(centroid_ll[0], centroid_ll[1])
        best_h = -1
        best_d2 = float("inf")
        best_xy: tuple[float, float] | None = None

        per = self.per
        cell = self.cell
        x0 = self.x0
        y0 = self.y0

        for cy in range(c0y, c1y + 1, stride):
            ty = cy // per
            ly = cy - ty * per
            py = y0 + (cy + 0.5) * cell
            for cx in range(c0x, c1x + 1, stride):
                tx = cx // per
                tile = self._tile(ty, tx)
                if tile is None:
                    continue
                h = tile[ly * per + (cx - tx * per)]
                if h < best_h:
                    continue
                px = x0 + (cx + 0.5) * cell
                if not point_in_rings(px, py, rings_xy):
                    continue
                d2 = (px - cx_ref) ** 2 + (py - cy_ref) ** 2
                if h > best_h or (h == best_h and d2 < best_d2):
                    best_h = h
                    best_d2 = d2
                    best_xy = (px, py)

        if best_xy is None or best_h <= 0:
            return None
        lat, lon = from_grid(best_xy[0], best_xy[1])
        return float(best_h), lat, lon


def fetch_haedarpunktar() -> dict[tuple[int, int], list[tuple[float, float, float]]]:
    """Fetch all official surveyed elevation points from IS_50V:haedarpunktar."""
    print(f"Fetching {HAED_TYPE}...", flush=True)
    body = wfs_csv({
        "typeNames": HAED_TYPE,
        "propertyName": "haeddypimetrar,geom",
        "count": 50000,
    })
    buckets: dict[tuple[int, int], list[tuple[float, float, float]]] = defaultdict(list)
    count = 0
    for row in csv.DictReader(io.StringIO(body)):
        m = POINT_RE.search(row.get("geom", ""))
        if not m:
            continue
        try:
            elev = float(row.get("haeddypimetrar") or 0)
        except ValueError:
            continue
        if elev <= 0:
            continue
        lon = float(m.group(1))
        lat = float(m.group(2))
        buckets[(int(math.floor(lat * 20)), int(math.floor(lon * 20)))].append((elev, lat, lon))
        count += 1
    print(f"  loaded {count} surveyed elevation points", flush=True)
    return buckets


def compute_summit_overrides(
    hp_buckets: dict[tuple[int, int], list[tuple[float, float, float]]],
    terrain: NearTerrain | None,
) -> tuple[dict[str, tuple[float, float]], dict[str, int]]:
    """Snap summit-type polygons in IS_50V:ornefni_flakar to their highest point."""
    kinds_sql = ",".join(f"'{k}'" for k in sorted(SUMMIT_KINDS))
    cql = f"nafnberi IN ({kinds_sql})"
    overrides: dict[str, tuple[float, float]] = {}
    counts = {"polygons": 0, "snapped_haedarpunktur": 0, "snapped_terrain": 0}

    start = 0
    while True:
        print(f"Fetching {FLAKAR_TYPE} (summit polygons) startIndex={start}...", flush=True)
        body = wfs_csv({
            "typeNames": FLAKAR_TYPE,
            "propertyName": "id,nafnberi,tilvist,geom",
            "cql_filter": cql,
            "sortBy": "id A",
            "startIndex": start,
            "count": PAGE_SIZE,
        })
        page_count = 0
        for row in csv.DictReader(io.StringIO(body)):
            page_count += 1
            tilvist = clean_field(row.get("tilvist", ""))
            if tilvist and tilvist.lower() not in ("er til", ""):
                continue
            fid = clean_field(row.get("id", ""))
            if not fid:
                continue
            rings = parse_polygon_rings(row.get("geom", ""))
            if not rings:
                continue
            counts["polygons"] += 1

            lons = [p[0] for r in rings for p in r]
            lats = [p[1] for r in rings for p in r]
            min_lon, max_lon = min(lons), max(lons)
            min_lat, max_lat = min(lats), max(lats)
            centroid = ((min_lat + max_lat) / 2.0, (min_lon + max_lon) / 2.0)

            # 1. Check official surveyed elevation points inside this polygon.
            best_hp: tuple[float, float, float] | None = None
            for by in range(int(math.floor(min_lat * 20)), int(math.floor(max_lat * 20)) + 1):
                for bx in range(int(math.floor(min_lon * 20)), int(math.floor(max_lon * 20)) + 1):
                    for elev, plat, plon in hp_buckets.get((by, bx), ()):
                        if min_lon <= plon <= max_lon and min_lat <= plat <= max_lat:
                            if (best_hp is None or elev > best_hp[0]) and point_in_rings(plon, plat, rings):
                                best_hp = (elev, plat, plon)

            # 2. Check 40 m ArcticDEM near layer inside this polygon (if available).
            best_dem = terrain.highest_in_polygon(rings, centroid) if terrain else None

            if best_hp and best_dem:
                # Prefer official LMÍ surveyed summit unless DEM finds a clearly higher peak (> 20 m) inside the polygon.
                if best_dem[0] > best_hp[0] + 20.0:
                    overrides[fid] = (best_dem[1], best_dem[2])
                    counts["snapped_terrain"] += 1
                else:
                    overrides[fid] = (best_hp[1], best_hp[2])
                    counts["snapped_haedarpunktur"] += 1
            elif best_hp:
                overrides[fid] = (best_hp[1], best_hp[2])
                counts["snapped_haedarpunktur"] += 1
            elif best_dem:
                overrides[fid] = (best_dem[1], best_dem[2])
                counts["snapped_terrain"] += 1

        print(
            f"  processed {page_count} polygons "
            f"(snapped: {counts['snapped_haedarpunktur']} haedarpunktur, {counts['snapped_terrain']} terrain)",
            flush=True,
        )
        if page_count < PAGE_SIZE:
            break
        start += PAGE_SIZE

    return overrides, counts


def main() -> None:
    parser = argparse.ArgumentParser(description="Build Sightline Icelandic place-name shards from IS 50V Örnefni.")
    parser.add_argument("out_dir", nargs="?", default=os.path.join("data", "places"))
    parser.add_argument("--terrain-dir", default=None, help="Path to local TF5NN/terrain/v1 directory for 40 m summit snapping")
    args = parser.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    terrain = NearTerrain(args.terrain_dir) if args.terrain_dir else None
    hp_buckets = fetch_haedarpunktar()
    summit_overrides, snap_counts = compute_summit_overrides(hp_buckets, terrain)

    shards: dict[str, list[tuple[str, float, float, str, int]]] = defaultdict(list)
    seen: set[tuple[str, int, int]] = set()
    edition = ""
    raw_rows = 0
    skipped_inactive = 0
    applied_snaps = 0

    start = 0
    while True:
        print(f"Fetching {KLASI_TYPE} startIndex={start}...", flush=True)
        body = wfs_csv({
            "typeNames": KLASI_TYPE,
            "propertyName": "id,ornefni,nafnberi,birtingarkvardi,tvinefni,tilvist,gagnasafn,geom",
            "sortBy": "id A",
            "startIndex": start,
            "count": PAGE_SIZE,
        })
        page_count = 0
        for row in csv.DictReader(io.StringIO(body)):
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
            fid = clean_field(row.get("id", ""))
            if fid in summit_overrides:
                lat, lon = summit_overrides[fid]
                applied_snaps += 1
            if not (62.5 <= lat <= 67.5 and -26.0 <= lon <= -12.0):
                continue
            kind = clean_field(row.get("nafnberi", ""))
            try:
                scale = int(float(row.get("birtingarkvardi") or 10))
            except ValueError:
                scale = 10

            names = [name]
            alt = clean_field(row.get("tvinefni", ""))
            if alt:
                for part in re.split(r"[,;/]", alt):
                    p = clean_field(part)
                    if p and fold(p) != fold(name):
                        names.append(p)

            lat_cell = round(lat * 200)
            lon_cell = round(lon * 200)
            for idx, nm in enumerate(names):
                key = (fold(nm), lat_cell, lon_cell)
                if key in seen:
                    continue
                seen.add(key)
                label = nm if idx == 0 else f"{nm} ({name})"
                shards[shard_key(nm)].append((label, round(lat, 4), round(lon, 4), kind, scale))

        print(f"  got {page_count} rows (unique entries so far: {len(seen)})", flush=True)
        if page_count < PAGE_SIZE:
            break
        start += PAGE_SIZE

    total_entries = 0
    total_bytes = 0
    shard_counts = {}
    for k in sorted(shards.keys()):
        items = shards[k]
        items.sort(key=lambda r: (-r[4], fold(r[0])))
        path = os.path.join(args.out_dir, f"{k}.tsv")
        lines = [f"{nm}\t{lat:.4f}\t{lon:.4f}\t{kind}\t{scale}\n" for nm, lat, lon, kind, scale in items]
        data = "".join(lines).encode("utf-8")
        with open(path, "wb") as fh:
            fh.write(data)
        shard_counts[k] = len(items)
        total_entries += len(items)
        total_bytes += len(data)

    meta = {
        "source": "IS 50V Örnefni & Hæðarpunktar, Náttúrufræðistofnun (formerly Landmælingar Íslands)",
        "edition": edition or "IS 50V",
        "license": "CC BY 4.0",
        "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
        "sourceUrl": "https://www.natt.is/",
        "summitSnap": {
            "source": "IS_50V:haedarpunktar + ArcticDEM 40 m (TF5NN/terrain near layer)" if terrain else "IS_50V:haedarpunktar",
            "polygonsChecked": snap_counts["polygons"],
            "snappedHaedarpunktur": snap_counts["snapped_haedarpunktur"],
            "snappedTerrain": snap_counts["snapped_terrain"],
            "applied": applied_snaps,
        },
        "entries": total_entries,
        "shards": shard_counts,
    }
    with open(os.path.join(args.out_dir, "meta.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=2)
        fh.write("\n")

    print(
        f"Wrote {total_entries} entries across {len(shards)} shards ({total_bytes / 1e6:.2f} MB; "
        f"snapped {applied_snaps} summits: {snap_counts['snapped_haedarpunktur']} haedarpunktur, "
        f"{snap_counts['snapped_terrain']} terrain).",
        flush=True,
    )


if __name__ == "__main__":
    main()
