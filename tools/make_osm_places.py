#!/usr/bin/env python3
"""
Extract named peaks, volcanoes, saddles and settlements in Iceland from a
Geofabrik OpenStreetMap PBF extract (iceland-latest.osm.pbf) into a small
pure-OSM TSV file (`data/places/osm.tsv`) for Sightline's place search.

Kept separate from the LMÍ IS 50V shards (`data/places/[a-z].tsv`) so OSM
(ODbL) and IS 50V (CC BY 4.0) stay cleanly separated as a Collective Database.

Zero external dependencies: pure Python 3 standard library PBF decoder.

Source: OpenStreetMap contributors, via Geofabrik (ODbL 1.0).
Usage:
  python3 tools/make_osm_places.py /path/to/iceland-latest.osm.pbf [output_tsv]
"""

import os
import re
import struct
import sys
import unicodedata
import zlib

KEEP_NATURAL = {
    "peak": ("fjall", 100),
    "volcano": ("fjall", 250),
    "saddle": ("skarð", 50),
    "cape": ("nes", 50),
}
KEEP_PLACE = {
    "city": ("byggðarkjarni", 2000),
    "town": ("byggðarkjarni", 1000),
    "village": ("byggðarkjarni", 500),
    "hamlet": ("bær", 100),
    "suburb": ("hverfi", 250),
    "isolated_dwelling": ("bær", 25),
    "farm": ("bær", 25),
    "island": ("eyja", 100),
    "islet": ("hólmi", 25),
}

ELE_RE = re.compile(r"(-?\d+(?:[.,]\d+)?)")
FOLD_MAP = str.maketrans({
    "á": "a", "é": "e", "í": "i", "ó": "o", "ú": "u", "ý": "y",
    "ö": "o", "ð": "d", "æ": "ae", "þ": "th",
})


def fold(text: str) -> str:
    return unicodedata.normalize("NFC", text).strip().lower().translate(FOLD_MAP)


def clean(text: str) -> str:
    return " ".join((text or "").replace("\t", " ").replace("\r", " ").replace("\n", " ").split())


def read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    shift = 0
    val = 0
    while True:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7


def zigzag(n: int) -> int:
    return (n >> 1) ^ -(n & 1)


def iter_fields(buf: bytes):
    pos = 0
    end = len(buf)
    while pos < end:
        tag, pos = read_varint(buf, pos)
        field_num = tag >> 3
        wire = tag & 7
        if wire == 0:
            val, pos = read_varint(buf, pos)
            yield field_num, wire, val
        elif wire == 2:
            length, pos = read_varint(buf, pos)
            yield field_num, wire, buf[pos : pos + length]
            pos += length
        elif wire == 1:
            yield field_num, wire, buf[pos : pos + 8]
            pos += 8
        elif wire == 5:
            yield field_num, wire, buf[pos : pos + 4]
            pos += 4
        else:
            raise ValueError(f"Unsupported wire type {wire}")


def unpack_packed_varints(buf: bytes) -> list[int]:
    out: list[int] = []
    pos = 0
    end = len(buf)
    while pos < end:
        val, pos = read_varint(buf, pos)
        out.append(val)
    return out


def parse_ele(val: str) -> str:
    m = ELE_RE.search(val)
    if not m:
        return ""
    num = float(m.group(1).replace(",", "."))
    if -100 <= num <= 2500:
        return str(int(round(num)))
    return ""


def process_primitive_block(raw: bytes, out: list[tuple[str, float, float, str, int, str]]) -> None:
    strings: list[str] = []
    groups: list[bytes] = []
    granularity = 100
    lat_offset = 0
    lon_offset = 0

    for fnum, wire, val in iter_fields(raw):
        if fnum == 1 and wire == 2:
            for sf, sw, sv in iter_fields(val):
                if sf == 1 and sw == 2:
                    strings.append(sv.decode("utf-8", errors="replace"))
        elif fnum == 2 and wire == 2:
            groups.append(val)
        elif fnum == 17 and wire == 0:
            granularity = val
        elif fnum == 19 and wire == 0:
            lat_offset = val
        elif fnum == 20 and wire == 0:
            lon_offset = val

    if not groups or not strings:
        return

    # Quick skip if this block doesn't mention name + (natural or place).
    str_idx = {s: i for i, s in enumerate(strings)}
    name_id = str_idx.get("name")
    if name_id is None:
        return
    nat_id = str_idx.get("natural")
    place_id = str_idx.get("place")
    if nat_id is None and place_id is None:
        return
    ele_id = str_idx.get("ele")
    alt_id = str_idx.get("alt_name")

    nat_vals = {str_idx[k]: v for k, v in KEEP_NATURAL.items() if k in str_idx}
    place_vals = {str_idx[k]: v for k, v in KEEP_PLACE.items() if k in str_idx}
    if not nat_vals and not place_vals:
        return

    scale_f = 1e-9

    def emit(raw_lat: int, raw_lon: int, name: str, alt: str, kind: str, rank: int, ele: str) -> None:
        lat = scale_f * (lat_offset + granularity * raw_lat)
        lon = scale_f * (lon_offset + granularity * raw_lon)
        if not (62.5 <= lat <= 67.5 and -26.0 <= lon <= -12.0):
            return
        nm = clean(name)
        if not nm:
            return
        out.append((nm, round(lat, 5), round(lon, 5), kind, rank, ele))
        if alt:
            for part in re.split(r"[;,/]", alt):
                p = clean(part)
                if p and fold(p) != fold(nm):
                    out.append((p, round(lat, 5), round(lon, 5), kind, max(25, rank // 2), ele))

    for group in groups:
        for gf, gw, gval in iter_fields(group):
            if gf == 2 and gw == 2:
                # DenseNodes
                lats_raw: list[int] = []
                lons_raw: list[int] = []
                kvs: list[int] = []
                for df, dw, dval in iter_fields(gval):
                    if df == 8 and dw == 2:
                        lats_raw = unpack_packed_varints(dval)
                    elif df == 9 and dw == 2:
                        lons_raw = unpack_packed_varints(dval)
                    elif df == 10 and dw == 2:
                        kvs = unpack_packed_varints(dval)
                if not kvs or not lats_raw:
                    continue
                cur_lat = 0
                cur_lon = 0
                kv_pos = 0
                kv_len = len(kvs)
                for idx in range(len(lats_raw)):
                    cur_lat += zigzag(lats_raw[idx])
                    cur_lon += zigzag(lons_raw[idx])
                    if kv_pos >= kv_len:
                        break
                    name_val = ""
                    alt_val = ""
                    ele_val = ""
                    matched_kind = ""
                    matched_rank = 0
                    while kv_pos < kv_len:
                        k = kvs[kv_pos]
                        kv_pos += 1
                        if k == 0:
                            break
                        v = kvs[kv_pos]
                        kv_pos += 1
                        if k == name_id:
                            name_val = strings[v]
                        elif k == nat_id and v in nat_vals:
                            matched_kind, matched_rank = nat_vals[v]
                        elif k == place_id and v in place_vals and not matched_kind:
                            matched_kind, matched_rank = place_vals[v]
                        elif k == ele_id:
                            ele_val = parse_ele(strings[v])
                        elif k == alt_id:
                            alt_val = strings[v]
                    if name_val and matched_kind:
                        emit(cur_lat, cur_lon, name_val, alt_val, matched_kind, matched_rank, ele_val)
            elif gf == 1 and gw == 2:
                # Non-dense Node
                keys: list[int] = []
                vals: list[int] = []
                nlat = 0
                nlon = 0
                for nf, nw, nval in iter_fields(gval):
                    if nf == 2 and nw == 2:
                        keys = unpack_packed_varints(nval)
                    elif nf == 3 and nw == 2:
                        vals = unpack_packed_varints(nval)
                    elif nf == 8 and nw == 0:
                        nlat = zigzag(nval)
                    elif nf == 9 and nw == 0:
                        nlon = zigzag(nval)
                name_val = ""
                alt_val = ""
                ele_val = ""
                matched_kind = ""
                matched_rank = 0
                for k, v in zip(keys, vals):
                    if k == name_id:
                        name_val = strings[v]
                    elif k == nat_id and v in nat_vals:
                        matched_kind, matched_rank = nat_vals[v]
                    elif k == place_id and v in place_vals and not matched_kind:
                        matched_kind, matched_rank = place_vals[v]
                    elif k == ele_id:
                        ele_val = parse_ele(strings[v])
                    elif k == alt_id:
                        alt_val = strings[v]
                if name_val and matched_kind:
                    emit(nlat, nlon, name_val, alt_val, matched_kind, matched_rank, ele_val)


def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: python3 tools/make_osm_places.py <iceland-latest.osm.pbf> [output_tsv]", file=sys.stderr)
        sys.exit(1)
    pbf_path = sys.argv[1]
    out_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join("data", "places", "osm.tsv")

    raw_items: list[tuple[str, float, float, str, int, str]] = []
    blocks = 0
    with open(pbf_path, "rb") as fh:
        while True:
            hdr_len_bytes = fh.read(4)
            if not hdr_len_bytes:
                break
            hdr_len = struct.unpack(">I", hdr_len_bytes)[0]
            hdr = fh.read(hdr_len)
            btype = ""
            datasize = 0
            for fnum, wire, val in iter_fields(hdr):
                if fnum == 1 and wire == 2:
                    btype = val.decode("ascii", errors="ignore")
                elif fnum == 3 and wire == 0:
                    datasize = val
            blob = fh.read(datasize)
            if btype != "OSMData":
                continue
            blocks += 1
            raw = b""
            for fnum, wire, val in iter_fields(blob):
                if fnum == 1 and wire == 2:
                    raw = val
                elif fnum == 3 and wire == 2:
                    raw = zlib.decompress(val)
            if raw:
                process_primitive_block(raw, raw_items)

    # Deduplicate by (folded_name, ~200m cell), keeping the entry with higher rank or elevation.
    dedup: dict[tuple[str, int, int], tuple[str, float, float, str, int, str]] = {}
    for item in raw_items:
        nm, lat, lon, kind, rank, ele = item
        key = (fold(nm), round(lat * 500), round(lon * 500))
        prev = dedup.get(key)
        if prev is None or (rank, 1 if ele else 0) > (prev[4], 1 if prev[5] else 0):
            dedup[key] = item

    items = sorted(dedup.values(), key=lambda r: (-r[4], fold(r[0])))
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    lines = [f"{nm}\t{lat:.5f}\t{lon:.5f}\t{kind}\t{rank}\t{ele}\n" for nm, lat, lon, kind, rank, ele in items]
    data = "".join(lines).encode("utf-8")
    with open(out_path, "wb") as fh:
        fh.write(data)
    print(f"Scanned {blocks} OSM blocks -> wrote {len(items)} entries to {out_path} ({len(data) / 1024:.1f} KB).")


if __name__ == "__main__":
    main()
