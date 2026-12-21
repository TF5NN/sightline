# Repeater sites

`repeaters.csv` lists Icelandic VHF/UHF repeater sites, one line per repeater:

- **F4x4**: Ferðaklúbburinn 4x4 repeaters (11)
- **Landsbjörg (SAR)**: search-and-rescue repeaters (43)
- **ÍRA**: amateur repeaters (12), plus ÍRA's APRS digipeaters (9)

Compiled November 2026.

## Sources

- ÍRA: <https://www.ira.is/endurvarpar/> and the ÍRA annual report 2026
  (section 13, repeaters as of 8 Feb 2026).
- 4x4 and SAR: repeater maps of the F4x4 communications committee, updated
  2025-10-08 (<https://www.f4x4.is/nefndir/fjarskiptanefnd/>). Red on the map
  means inactive.
- Positions for 4x4 and SAR sites: known site coordinates where available;
  otherwise the map dots matched to Landmælingar IS 50V place names and
  OpenStreetMap summit/mast nodes.
- Checked November 2026: both maps were georeferenced and every line compared
  with its map dot. All 54 dots are accounted for. The map dots themselves are
  hand-placed and typically 2–10 km off.
- Which sites are active comes from the October 2025 maps.

## Caveats

- **Antenna height above ground is known for only a few sites.** Elsewhere the
  column is empty; fill in or use a default.
- `DEM elev.` is from the 90 m model and reads low on sharp peaks. Prefer the
  stated/OSM elevation, or read the 2 m / 10 m data at the point.
- Check `Coord confidence` and `Notes`. "Low" rows are estimated from the map
  (±10 km) or sit on a glacier/valley label.
- Gagnheiði and Oddsskarð sit close together on the SAR map with one dot red.
  By position, the black (active) dot is Gagnheiði and the red one Oddsskarð.
- **Frequencies for the 4x4 and SAR repeaters are deliberately left out.** The
  clubs do not publish them. An automatic check fails if one appears in
  `stations.csv`.

# Icelandic place names (`data/places/`)

`data/places/` holds first-letter TSV shards (`a.tsv` … `z.tsv`, `_.tsv`) used
by Sightline's collapsible place search (`js/places.js`). Nothing is downloaded
on page load; a shard is fetched only when the user opens search and types a
place name.

- **Source:** IS 50V Örnefni & Hæðarpunktar (`IS_50V:v_ornefni_klasi`,
  `IS_50V:ornefni_flakar`, `IS_50V:haedarpunktar`), provided by
  [Náttúrufræðistofnun](https://www.natt.is/) (formerly Landmælingar Íslands).
- **License:** [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/).
- **Modifications:** Filtered to extant entries (`Er til`), primary and
  alternate names (`tvinefni`) folded to ASCII first-letter shards with WGS84
  coordinates rounded to 4 decimal places (`~11 m`), feature word (`nafnberi`)
  and display scale (`birtingarkvardi`). Mountain, peak, hill and ridge
  polygons are snapped from their base centroid to their summit using
  `IS_50V:haedarpunktar` and (where no surveyed point sits on the peak) the
  highest 40 m cell in `TF5NN/terrain` (ArcticDEM v4.1, CC BY 4.0).
- **Rebuild:** `python3 tools/make_places.py data/places --terrain-dir /path/to/terrain/v1`

### OpenStreetMap peak & settlement overlay (`data/places/osm.tsv`)

Kept as a separate file from the LMÍ IS 50V shards (forming a Collective
Database) so matching searches snap directly onto the peak triangles and town
labels shown on the OpenStreetMap background map, while keeping ODbL and
CC BY 4.0 cleanly separated.

- **Source:** © [OpenStreetMap](https://www.openstreetmap.org/copyright)
  contributors, via [Geofabrik](https://download.geofabrik.de/europe/iceland.html).
- **License:** [Open Database License (ODbL 1.0)](https://opendatacommons.org/licenses/odbl/).
- **Rebuild:** `python3 tools/make_osm_places.py /path/to/iceland-latest.osm.pbf data/places/osm.tsv`
