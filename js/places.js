// Client-side search over official Icelandic place names (IS 50V Örnefni,
// Náttúrufræðistofnun, CC BY 4.0), Sightline's own stations sheet, direct
// coordinates, and Maidenhead grid locators.
//
// Zero network requests on page load: first-letter TSV shards under
// data/places/ are fetched only when the user opens search and types.

import { haversineDistance, initialBearing } from './geo.js';

const FOLD = {
  á: 'a', é: 'e', í: 'i', ó: 'o', ú: 'u', ý: 'y', ö: 'o', ð: 'd', æ: 'ae', þ: 'th',
  à: 'a', è: 'e', ì: 'i', ò: 'o', ù: 'u', ä: 'a', ë: 'e', ï: 'i', ü: 'u', å: 'a', ø: 'o',
};
const FOLD_RE = /[áéíóúýöðæþàèìòùäëïüåø]/g;

/** Fold Icelandic and Latin characters to lowercase ASCII for forgiving matching. */
export function foldPlace(text) {
  return String(text ?? '')
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(FOLD_RE, (ch) => FOLD[ch] ?? ch);
}

/** Shard filename stem ('a'..'z' or '_') for a place name or search query. */
export function shardKey(text) {
  const f = foldPlace(text);
  return f && f[0] >= 'a' && f[0] <= 'z' ? f[0] : '_';
}

// Common Icelandic feature words (IS 50V `nafnberi`) translated for the English UI.
const KIND_EN = {
  fjall: 'mountain',
  fell: 'mountain',
  tindur: 'peak',
  hnúkur: 'peak',
  hnjúkur: 'peak',
  hæð: 'hill',
  hóll: 'hill',
  borg: 'hill / crag',
  hryggur: 'ridge',
  ás: 'ridge',
  hlíð: 'slope',
  brekka: 'slope',
  brún: 'cliff edge',
  hamar: 'cliff',
  klettur: 'crag',
  skarð: 'pass',
  heiði: 'heath',
  dalur: 'valley',
  gil: 'gorge',
  gljúfur: 'canyon',
  jökull: 'glacier',
  hraun: 'lava field',
  sandur: 'sand plain',
  mýri: 'marsh',
  nes: 'peninsula',
  höfði: 'headland',
  tangi: 'spit',
  eyja: 'island',
  eyri: 'spit',
  hólmi: 'islet',
  sker: 'skerry',
  fjörður: 'fjord',
  vík: 'bay',
  flói: 'bay',
  vogur: 'cove',
  stöðuvatn: 'lake',
  vatn: 'lake',
  tjörn: 'pond',
  lón: 'lagoon',
  á: 'river',
  lækur: 'stream',
  foss: 'waterfall',
  byggðarkjarni: 'town',
  þéttbýli: 'town',
  bær: 'farm',
  eyðibýli: 'abandoned farm',
  sveitarfélag: 'municipality',
  hverfi: 'district',
  flugvöllur: 'airport',
  höfn: 'harbour',
  viti: 'lighthouse',
  skáli: 'hut',
};

/** Readable feature type in English or Icelandic. */
export function formatPlaceKind(kind, language = 'en') {
  if (!kind) return '';
  if (language === 'is') return kind;
  return KIND_EN[kind.toLowerCase()] ?? kind;
}

const MAIDENHEAD_RE = /^([A-Ra-r])([A-Ra-r])([0-9])([0-9])(?:([A-Xa-x])([A-Xa-x])(?:([0-9])([0-9]))?)?$/;
const COORD_RE = /^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/;

/**
 * Parse a direct lat/lon pair (e.g. "64.430, -16.710") or Maidenhead grid locator
 * (e.g. "HP94" or "HP94ad") into a search result, or return null.
 * @param {string} query
 */
export function parseDirectLocation(query) {
  const trimmed = String(query ?? '').trim();
  if (!trimmed) return null;

  const mh = MAIDENHEAD_RE.exec(trimmed);
  if (mh) {
    const lonField = (mh[1].toUpperCase().charCodeAt(0) - 65) * 20 - 180;
    const latField = (mh[2].toUpperCase().charCodeAt(0) - 65) * 10 - 90;
    let lon = lonField + Number(mh[3]) * 2;
    let lat = latField + Number(mh[4]) * 1;
    let dLon = 2;
    let dLat = 1;
    if (mh[5] && mh[6]) {
      lon += (mh[5].toLowerCase().charCodeAt(0) - 97) * (2 / 24);
      lat += (mh[6].toLowerCase().charCodeAt(0) - 97) * (1 / 24);
      dLon = 2 / 24;
      dLat = 1 / 24;
      if (mh[7] && mh[8]) {
        lon += Number(mh[7]) * (2 / 240);
        lat += Number(mh[8]) * (1 / 240);
        dLon = 2 / 240;
        dLat = 1 / 240;
      }
    }
    const code = trimmed.slice(0, 4).toUpperCase() + trimmed.slice(4).toLowerCase();
    return {
      name: code,
      lat: Math.round((lat + dLat / 2) * 10000) / 10000,
      lon: Math.round((lon + dLon / 2) * 10000) / 10000,
      kind: 'grid',
      scale: 10000,
      source: /** @type {'direct'} */ ('direct'),
    };
  }

  const cm = COORD_RE.exec(trimmed);
  if (cm) {
    const lat = Number(cm[1]);
    const lon = Number(cm[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      return {
        name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`,
        lat,
        lon,
        kind: 'coords',
        scale: 10000,
        source: /** @type {'direct'} */ ('direct'),
      };
    }
  }
  return null;
}

/**
 * Parse one TSV shard (`name\tlat\tlon\tkind\tscale`) into searchable records.
 * @param {string} text
 */
export function parseShard(text) {
  const entries = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const name = parts[0];
    const lat = Number(parts[1]);
    const lon = Number(parts[2]);
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const eleRaw = parts[5] ? Number(parts[5]) : NaN;
    entries.push({
      name,
      folded: foldPlace(name),
      lat,
      lon,
      kind: parts[3] ?? '',
      scale: Number(parts[4]) || 10,
      ele: Number.isFinite(eleRaw) ? eleRaw : null,
    });
  }
  return entries;
}

const COMPASS8 = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/** Distance (km) and 8-point compass direction from `ref` to `point`, for disambiguating same-name places. */
export function relativeWhere(ref, point) {
  const metres = haversineDistance(ref, point);
  const bearing = initialBearing(ref, point);
  return {
    km: metres / 1000,
    compass: COMPASS8[Math.round(bearing / 45) % 8],
  };
}

/**
 * Search loaded place entries, optional OSM peak/settlement entries, and local stations for `query`.
 * When an IS 50V place matches an OSM node of the same name within 2 km, snaps to the OSM coordinate
 * (so pins land directly on the OSM map label/peak icon) and attaches OSM elevation if present.
 *
 * @param {{
 *   query: string,
 *   entries?: ReturnType<typeof parseShard>,
 *   osmEntries?: ReturnType<typeof parseShard>,
 *   stations?: any[],
 *   center?: { lat: number, lon: number } | null,
 *   limit?: number,
 * }} options
 */
export function searchPlaces({ query, entries = [], osmEntries = [], stations = [], center = null, limit = 8 }) {
  const direct = parseDirectLocation(query);
  if (direct) return [direct];

  const q = foldPlace(query);
  if (q.length < 2) return [];

  const allowSub = q.length >= 3;
  const matches = [];

  const scoreItem = (folded, nameLen, scale, lat, lon) => {
    let tier = -1;
    if (folded === q) tier = 0;
    else if (folded.startsWith(q)) tier = 1;
    else if (allowSub && (folded.includes(` ${q}`) || folded.includes(`-${q}`))) tier = 2;
    else if (allowSub && folded.includes(q)) tier = 3;
    if (tier < 0) return null;
    const distKm = center ? haversineDistance(center, { lat, lon }) / 1000 : 0;
    // Higher scale wins strongly; closer to current view breaks ties among same-scale duplicates.
    const prominence = Math.log10(Math.max(10, scale));
    const rank = tier * 100 - prominence * 12 + distKm * 0.015 + nameLen * 0.02;
    return { tier, rank };
  };

  for (const s of stations) {
    const label = [s.callsign, s.name].filter(Boolean).join(' ');
    const foldedCall = foldPlace(s.callsign || '');
    const foldedName = foldPlace(s.name || '');
    const foldedLabel = foldPlace(label);
    const best = [
      foldedCall ? scoreItem(foldedCall, foldedCall.length, 1500, s.lat, s.lon) : null,
      foldedName ? scoreItem(foldedName, foldedName.length, 1200, s.lat, s.lon) : null,
      scoreItem(foldedLabel, foldedLabel.length, 1000, s.lat, s.lon),
    ]
      .filter(Boolean)
      .sort((a, b) => a.rank - b.rank)[0];
    if (!best) continue;
    matches.push({
      name: label,
      lat: s.lat,
      lon: s.lon,
      kind: 'station',
      scale: 1200,
      ele: null,
      source: /** @type {'station'} */ ('station'),
      station: s,
      rank: best.rank,
    });
  }

  // Index matching OSM nodes by folded name so IS 50V results snap cleanly to OSM map markers.
  const osmByFolded = new Map();
  const osmMatched = [];
  for (let i = 0; i < osmEntries.length; i++) {
    const o = osmEntries[i];
    const s = scoreItem(o.folded, o.name.length, o.scale, o.lat, o.lon);
    if (!s) continue;
    const rec = { entry: o, score: s, used: false };
    osmMatched.push(rec);
    if (!osmByFolded.has(o.folded)) osmByFolded.set(o.folded, []);
    osmByFolded.get(o.folded).push(rec);
  }

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const s = scoreItem(e.folded, e.name.length, e.scale, e.lat, e.lon);
    if (!s) continue;
    let lat = e.lat;
    let lon = e.lon;
    let ele = e.ele ?? null;
    const candidates = osmByFolded.get(e.folded);
    if (candidates) {
      let bestOsm = null;
      let bestDist = 2000; // snap when OSM node with same name is within 2 km
      for (const rec of candidates) {
        const d = haversineDistance(e, rec.entry);
        if (d < bestDist) {
          bestDist = d;
          bestOsm = rec;
        }
      }
      if (bestOsm) {
        lat = bestOsm.entry.lat;
        lon = bestOsm.entry.lon;
        ele = bestOsm.entry.ele;
        bestOsm.used = true;
      }
    }
    matches.push({
      name: e.name,
      lat,
      lon,
      kind: e.kind,
      scale: e.scale,
      ele,
      source: /** @type {'place'} */ ('place'),
      rank: s.rank,
    });
  }

  // Include any matching OSM peaks/settlements that had no IS 50V twin nearby.
  for (const rec of osmMatched) {
    if (rec.used) continue;
    const o = rec.entry;
    matches.push({
      name: o.name,
      lat: o.lat,
      lon: o.lon,
      kind: o.kind,
      scale: o.scale,
      ele: o.ele,
      source: /** @type {'place'} */ ('place'),
      rank: rec.score.rank,
    });
  }

  matches.sort((a, b) => a.rank - b.rank);
  return matches.slice(0, limit);
}

/**
 * Lazy loader for first-letter shards under `baseUrl` (default `data/places/`) plus `osm.tsv`.
 * @param {{ baseUrl?: string, fetchImpl?: typeof fetch, version?: string }} [options]
 */
export function createPlaceSearcher({ baseUrl = 'data/places/', fetchImpl = globalThis.fetch, version = '3' } = {}) {
  const shards = new Map(); // key -> Promise<entries>
  const suffix = version ? `?v=${version}` : '';

  function loadShard(key) {
    if (!shards.has(key)) {
      const promise = fetchImpl(`${baseUrl}${key}.tsv${suffix}`)
        .then((resp) => {
          if (resp.status === 404) return [];
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          return resp.text().then(parseShard);
        })
        .catch((err) => {
          if (shards.get(key) === promise) shards.delete(key);
          throw err;
        });
      shards.set(key, promise);
    }
    return shards.get(key);
  }

  /**
   * Search stations + the relevant first-letter IS 50V shard + OSM peak/settlement overlay.
   * @param {{ query: string, stations?: any[], center?: { lat: number, lon: number } | null, limit?: number }} options
   */
  async function search({ query, stations = [], center = null, limit = 8 }) {
    const direct = parseDirectLocation(query);
    if (direct) return [direct];
    const q = foldPlace(query);
    if (q.length < 2) return [];
    const [entries, osmEntries] = await Promise.all([
      loadShard(shardKey(q)),
      loadShard('osm').catch(() => []),
    ]);
    return searchPlaces({ query, entries, osmEntries, stations, center, limit });
  }

  return { search, loadShard };
}
