// The page itself: the map, the two waypoints, the station choices, and the
// order things happen in.
//
// The opening view is deliberately bare: map, terrain profile and the line of
// sight, with ground above the line drawn in red. "Estimate radio link" opens
// the radio part: band, radio and antenna lists, and the link verdict.
//
// When both points are placed it:
//   1. draws a draft from the 10 m data,
//   2. decides where 2 m data would change the answer (near both antennas and
//      wherever the ground comes close to a narrow Fresnel zone),
//   3. loads just those stretches (asking first if the download is large).
// Changing a setting redoes the sums at once and only downloads more terrain
// if the new settings need stretches that were not loaded before.
//
// L (Leaflet) is loaded by index.html before this file; Plotly and GeoTIFF
// are loaded on demand by js/vendor.js so the map opens right away.

import { clearProfile, drawProfile, isCompact } from './chart.js';
import { geodesicDistance, pointAlong } from './geo.js';
import { seaLevelOffset } from './geoid.js';
import {
  FROM_10M,
  FROM_2M,
  FROM_FILL,
  buildProfile,
  composeTrack,
  detailSpacing,
  fillGaps,
  heightRange,
  stretchSamples,
} from './profile.js';
import {
  STATUS_BLOCKED,
  STATUS_GRAZING,
  dbmToWatts,
  detailStretches,
  linkEstimate,
  mergeStretches,
  subtractStretches,
  wattsToDbm,
} from './radio.js';
import {
  ANTENNAS,
  BANDS,
  RADIOS,
  antennasFor,
  defaultSettings,
  bandStart,
  mirrorStations,
  radiosFor,
  resolveRadio,
  settingsForBand,
  settingsFromAddress,
  settingsToAddress,
  validOverride,
} from './settings.js';
import {
  layerNotice,
  layerNotices,
  readStations,
  stationBand,
  stationFrequencies,
  stationFrequencyParts,
  stationKind,
  stationLabel,
  settingsWithStation,
  stationLayers,
  layerName,
} from './stations.js';
import { count as fmtCount, lang, named, t } from './i18n.js';
import { createCoverage } from './coverage.js';
import { createLookAround } from './lookaround.js';
import { LAYERS_URL, SAME_SPOT, bestOf, estimateLink, estimateWords, openBackground, openLayers } from './sight.js';
import { ownDraft } from './owndraft.js';
import { localOverride } from './overrides.js';
import { createPlaceSearcher, formatPlaceKind, relativeWhere } from './places.js';
import { createTerrain } from './terrain.js';
import { loadGeoTIFF, loadPlotly } from './vendor.js';

const { L } = globalThis;

// --- fixed choices -----------------------------------------------------------

const START_VIEW = { centre: [64.9, -18.6], zoom: 6 }; // Iceland
const DRAFT_MAX_SAMPLES = 4000;
// 2 m detail loads on its own when the download is smaller than this. Above it
// the app asks first, so nobody burns mobile data by accident.
const AUTO_DETAIL_BYTES = 15_000_000;
// After the first round of 2 m data, the answer can shift enough to make a
// new stretch "close". Look again this many times at most.
const DETAIL_PASSES = 3;
const LABELS = ['A', 'B'];

// --- page elements ---------------------------------------------------------

const $ = (id) => document.getElementById(id);
const el = {
  hint: $('hint'),
  stationsLine: $('stations-line'),
  layerNotices: $('layer-notices'),
  sightLine: $('sight-line'),
  coverageLine: $('coverage-line'),
  coverageNote: $('coverage-note'),
  chart: $('chart'),
  readout: $('readout'),
  legend: $('legend'),
  legendFresnel: $('legend-fresnel'),
  legendGrazing: $('legend-grazing'),
  bareControls: $('bare-controls'),
  linkToggle: $('link-toggle'),
  linkPanel: $('link-panel'),
  linkNote: $('link-note'),
  verdictBox: $('verdict-box'),
  status: $('status'),
  loadDetail: $('load-detail'),
  locate: $('locate'),
  swap: $('swap'),
  clear: $('clear'),
  look: $('look'),
  coverage: $('coverage'),
  lookDialog: $('look-dialog'),
  lookView: $('look-view'),
  lookStyles: $('look-styles'),
  lookFacing: $('look-facing'),
  lookCredit: $('look-credit'),
  lookNearest: $('look-nearest'),
  lookClose: $('look-close'),
  placeSearch: $('place-search'),
  placeInput: $('place-input'),
  placeResults: $('place-results'),
  placeStatus: $('place-status'),
  share: $('share'),
  about: $('about'),
  aboutOpen: $('about-open'),
  powerUnit: $('power-unit'),
  sensNote: $('sens-note'),
};
// Number boxes under Advanced, and the hand-typed figure ("override") each one sets.
const OVERRIDE_FIELDS = {
  freq: 'freqMHz',
  'gain-a': 'gainA',
  'gain-b': 'gainB',
  'cable-a': 'cableA',
  'cable-b': 'cableB',
  'sens-a': 'sensA',
  'sens-b': 'sensB',
};
const POWER_FIELDS = { 'power-a': 'powerA', 'power-b': 'powerB' };

// --- state -------------------------------------------------------------------

// For development: ?terrain=http://localhost:8081 reads tiles from another address (on this computer only).
const terrainOverride = localOverride('terrain');
let terrainInstance = null;
let terrainLoading = null;
function getTerrain() {
  if (terrainInstance) return Promise.resolve(terrainInstance);
  if (!terrainLoading) {
    terrainLoading = loadGeoTIFF()
      .then((GeoTIFF) => {
        terrainInstance = createTerrain(terrainOverride ? { GeoTIFF, baseUrl: terrainOverride } : { GeoTIFF });
        return terrainInstance;
      })
      .catch((error) => {
        terrainLoading = null;
        throw error;
      });
  }
  return terrainLoading;
}

const state = {
  waypoints: [], // { lat, lon }, at most two for now
  settings: defaultSettings(),
  run: 0, // goes up every time something changes, so old downloads can be ignored
  controller: null,
  draft: null, // the 10 m profile of the current path
  stretches: [], // 2 m stretches loaded so far for the current path
  approved: false, // has the user said yes to a large 2 m download for this path?
  shown: null, // what is on screen: { track, ground, link }
  pending: false,
  stations: [], // from data/stations.csv, once it has loaded
  layersOn: new Set(), // ids of the station layers showing on the map
  layersWanted: [], // layer ids named in the page address, switched on once the sheet has loaded
};

// --- map ---------------------------------------------------------------------

const map = L.map('map', { zoomControl: true }).setView(START_VIEW.centre, START_VIEW.zoom);
// Two backgrounds to choose from with the layers button in the corner of the map.
const backgrounds = {
  map: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }),
  // Sentinel-2 satellite pictures, 10 m detail, free for non-commercial use with this credit.
  sat: L.tileLayer('https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/{z}/{y}/{x}.jpg', {
    maxZoom: 19,
    maxNativeZoom: 14, // the pictures stop here; closer in they are enlarged
    attribution:
      '<a href="https://cloudless.eox.at">EOxCloudless</a> by <a href="https://eox.at">EOX IT Services GmbH</a> (Contains modified Copernicus Sentinel data 2024)',
  }),
};
let background = 'map';
backgrounds.map.addTo(map);
// The layers button. Its names are in the page's language, so it is built again when that changes.
const overlays = []; // [{ id, group }] the station layers, in order
let layersControl = null;
function buildLayersControl() {
  layersControl?.remove();
  layersControl = L.control.layers(
    { [t('map.background.map')]: backgrounds.map, [t('map.background.sat')]: backgrounds.sat },
    null,
    { position: 'topright' },
  ).addTo(map);
  for (const { id, group } of overlays) layersControl.addOverlay(group, layerName(id));
}
buildLayersControl();
function showBackground(name) {
  background = backgrounds[name] ? name : 'map';
  for (const [key, layer] of Object.entries(backgrounds)) {
    if (key === background) layer.addTo(map);
    else layer.remove();
  }
}
map.on('baselayerchange', (event) => {
  background = event.layer === backgrounds.sat ? 'sat' : 'map';
  writeAddress();
});

const markers = [];
// A white edge under the path keeps it readable on the satellite picture.
const pathEdge = L.polyline([], { color: '#ffffff', weight: 6, opacity: 0.75, interactive: false }).addTo(map);
const pathLine = L.polyline([], { color: '#2f6fb7', className: 'map-path', weight: 3, opacity: 0.9 }).addTo(map);
const problemLines = L.layerGroup().addTo(map);
const hoverDot = L.circleMarker([0, 0], {
  radius: 6,
  color: '#ffffff',
  weight: 2,
  fillColor: '#203b3d',
  className: 'map-hover',
  fillOpacity: 1,
  interactive: false,
});

function pinIcon(label) {
  return L.divIcon({
    className: '',
    html: `<div class="pin"><span>${label}</span></div>`,
    iconSize: [34, 34], // big enough to grab with a thumb
    iconAnchor: [17, 34],
  });
}

function drawPath() {
  if (state.waypoints.length < 2) {
    pathLine.setLatLngs([]);
    pathEdge.setLatLngs([]);
    return;
  }
  const [a, b] = state.waypoints;
  const steps = 32; // enough to show the slight curve of a long path
  const line = [];
  for (let i = 0; i <= steps; i++) {
    const p = pointAlong(a, b, i / steps);
    line.push([p.lat, p.lon]);
  }
  pathLine.setLatLngs(line);
  pathEdge.setLatLngs(line);
}

/**
 * Colour the problem stretches of the path on the map: red where the ground is
 * above the line of sight, and (with the radio link part open) amber where it
 * comes inside 60% of the Fresnel zone.
 */
function drawProblemsOnMap(track, status, showGrazing) {
  problemLines.clearLayers();
  let current = null; // { kind, points }
  const finish = () => {
    if (current && current.points.length > 1) {
      L.polyline(current.points, {
        color: current.kind === STATUS_BLOCKED ? '#c0392b' : '#d98a00',
        className: current.kind === STATUS_BLOCKED ? 'map-bad' : 'map-marginal',
        weight: 6,
        opacity: 0.95,
        interactive: false,
      }).addTo(problemLines);
    }
    current = null;
  };
  for (let i = 0; i < status.length; i++) {
    const kind = status[i];
    if (kind !== STATUS_BLOCKED && !(showGrazing && kind === STATUS_GRAZING)) {
      finish();
      continue;
    }
    if (!current || current.kind !== kind) {
      finish();
      current = { kind, points: i > 0 ? [[track.lat[i - 1], track.lon[i - 1]]] : [] };
    }
    current.points.push([track.lat[i], track.lon[i]]);
  }
  finish();
}

function syncMarkers() {
  while (markers.length > state.waypoints.length) markers.pop().remove();
  state.waypoints.forEach((wp, index) => {
    if (!markers[index]) {
      const marker = L.marker([wp.lat, wp.lon], { draggable: true, icon: pinIcon(LABELS[index]) }).addTo(map);
      marker.on('drag', () => {
        const pos = marker.getLatLng();
        // A pin that is dragged away is no longer on the station it was put on.
        state.waypoints[index] = { lat: pos.lat, lon: pos.lng };
        drawPath();
      });
      marker.on('dragstart', () => problemLines.clearLayers());
      marker.on('dragend', () => pathChanged());
      markers[index] = marker;
    } else {
      markers[index].setLatLng([wp.lat, wp.lon]);
    }
  });
  drawPath();
}

map.on('click', (event) => {
  if (state.waypoints.length >= 2) {
    setStatus(() => t('status.bothPlaced'));
    return;
  }
  state.waypoints.push({ lat: event.latlng.lat, lon: event.latlng.lng });
  pathChanged();
});

// --- station layers (repeaters and other fixed stations from data/stations.csv) ---

const stationGroups = new Map(); // layer id -> the Leaflet group holding its markers
const stationById = (id) => state.stations.find((s) => s.id.toLowerCase() === String(id).toLowerCase());

/** A station's marker. `verdict` colours it by whether it can be worked from point A: 'good', 'marginal' or 'unlikely'. */
function stationIcon(verdict = '') {
  return L.divIcon({
    className: '',
    html: `<div class="station-dot${verdict ? ` sight-${verdict}` : ''}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 9v11M8 20l4-11 4 11M9.2 16.5h5.6"/><path d="M8.2 6.8a5.4 5.4 0 0 1 7.6 0M5.6 4.2a9 9 0 0 1 12.8 0"/></svg></div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
    popupAnchor: [0, -12],
  });
}

/** One line of a station's details: a small label and its value. */
function detailLine(label, value, note = '') {
  const line = document.createElement('p');
  line.className = 'detail';
  const key = document.createElement('span');
  key.className = 'k';
  key.textContent = label;
  const text = document.createElement('span');
  text.textContent = value;
  if (note) {
    const small = document.createElement('span');
    small.className = 'assumed';
    small.textContent = ` ${note}`;
    text.append(small);
  }
  line.append(key, text);
  return line;
}

/**
 * Every station on the layers that are on whose marker is within a finger's width of this one.
 * Different layers often share a mountain (ÍRA, 4x4 and SAR on Bláfjöll), and only the top
 * marker can be tapped, so its card lists them all.
 */
function stationsNear(marker) {
  const here = map.latLngToContainerPoint(marker.getLatLng());
  const near = sites.filter((site) => site.marker === marker || (map.hasLayer(site.marker) && map.latLngToContainerPoint(site.marker.getLatLng()).distanceTo(here) < 16));
  // The tapped marker's own stations first.
  near.sort((x, y) => (y.marker === marker) - (x.marker === marker));
  return near.flatMap((site) => site.stations);
}

/** What a tap on a site shows: every station there, one card each. */
function sitePopup(stations) {
  const box = document.createElement('div');
  box.className = 'station-popup';
  box.append(...stations.map(stationCard));
  return box;
}

/** One station: who it is, how to work it, and the buttons to use it as a point. */
function stationCard(station) {
  const box = document.createElement('div');
  box.className = 'station-card';
  const title = document.createElement('h3');
  title.textContent = [station.callsign, station.name].filter(Boolean).join(' ');
  const kind = document.createElement('p');
  kind.className = 'kind';
  kind.textContent = [stationKind(station), station.status && named(`status.${station.status}`, station.status)].filter(Boolean).join(' · ');
  box.append(title, kind);
  const seen = sightFromA.stations.get(station.id);
  if (seen) {
    const line = document.createElement('p');
    line.className = `sight sight-${seen.kind}`;
    line.textContent = estimateWords(seen);
    box.append(line);
  }

  const frequencies = stationFrequencyParts(station);
  if (frequencies.length) {
    // What to put in the radio, one figure per line.
    const dial = document.createElement('div');
    dial.className = 'freq';
    dial.append(...frequencies.map((part) => detailLine(part.label, part.value)));
    box.append(dial);
  }
  const guess = (key) => (station.assumed.includes(key) ? t('station.assumed') : '');
  box.append(
    detailLine(t('station.power'), `${station.powerW} W`, guess('powerW')),
    detailLine(t('station.antenna'), `${station.antenna ? `${station.antenna}, ` : ''}${station.gainDbi} dBi`, guess('gainDbi')),
    detailLine(t('station.height'), t('station.heightValue', { height: station.heightM }), guess('heightM')),
  );
  if (station.confidence) {
    const confidence = named(`confidence.${station.confidence}`, station.confidence);
    box.append(detailLine(t('station.position'), t('station.confidence', { confidence })));
  }
  // The sheet's notes, in Icelandic too where the sheet has them (the notes_is column).
  const notesText = (lang() === 'is' && station.notesIs) || station.notes;
  if (notesText) {
    const notes = document.createElement('p');
    notes.className = 'notes';
    notes.textContent = notesText;
    if (notesText !== station.notesIs) notes.lang = 'en';
    box.append(notes);
  }
  // Who may use this station (licence, members only ...).
  const rule = layerNotice(station.layer);
  if (rule) {
    const line = document.createElement('p');
    line.className = 'rule';
    line.textContent = t(rule);
    box.append(line);
  }

  const buttons = document.createElement('p');
  buttons.className = 'use';
  // Point B only makes sense once there is a point A.
  const ends = state.waypoints.length === 0 ? [0] : [0, 1];
  for (const index of ends) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t('station.use', { end: LABELS[index] });
    button.dataset.end = LABELS[index].toLowerCase();
    button.addEventListener('click', () => {
      map.closePopup();
      useStation(station, index);
    });
    buttons.append(button);
  }
  box.append(buttons);
  return box;
}

/** Put point A or B on a station and fill in that end of the link from what the sheet says about it. */
function useStation(station, index) {
  state.waypoints[index] = { lat: station.lat, lon: station.lon, station: station.id };

  state.settings = settingsWithStation(state.settings, station, index);
  showSettings();
  pathChanged();
}

/** Under the map: the notices for the station layers that are on (see layerNotices in js/stations.js). */
function showLayerNotices() {
  const keys = layerNotices(state.layersOn);
  el.layerNotices.hidden = keys.length === 0;
  el.layerNotices.replaceChildren(
    ...keys.map((key) => {
      const line = document.createElement('p');
      line.textContent = t(key);
      if (key === 'notice.data') {
        // And an invitation to send better data, through the About page in the page's language.
        line.className = 'general';
        const link = document.createElement('a');
        link.href = t('notice.betterUrl');
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = t('notice.betterLink');
        const [before, after] = t('notice.better').split('{link}');
        line.append(` ${before}`, link, after);
      }
      return line;
    }),
  );
}

/** Under the hint: which stations the two points are on, and how to work them. */
function showStationsLine() {
  const lines = [];
  state.waypoints.forEach((wp, index) => {
    const station = wp.station && stationById(wp.station);
    if (!station) return;
    const frequencies = stationFrequencies(station);
    lines.push(`${LABELS[index]}: ${stationLabel(station)}${frequencies ? `. ${frequencies}.` : ''}`);
  });
  el.stationsLine.hidden = lines.length === 0;
  el.stationsLine.replaceChildren(
    ...lines.map((text) => {
      const line = document.createElement('span');
      line.textContent = text;
      return line;
    }),
  );
}

// --- which stations can be seen from point A (a first look, Iceland only) ------

// For development and the checks: ?horizon=http://localhost:8082/v1/ reads the terrain layers from another
// address. On this computer only: the layers include code, and the page runs it (see js/overrides.js).
const layersUrl = localOverride('horizon') ?? LAYERS_URL;
// For comparing the two sources of the draft: ?draft=arcticdem reads it from ArcticDEM even in Iceland.
const draftSource = new URLSearchParams(location.search).get('draft');
const siteKey = (station) => `${station.lat},${station.lon}`;
const sites = []; // every marker on the station layers: { layer, marker, stations }
const sightFromA = {
  key: '', // what the results on screen were worked out for
  results: new Map(), // site key -> the best link estimate among the stations there
  stations: new Map(), // station id -> its own link estimate
};

/**
 * The link from A to each station at one site, estimated on a coarse terrain profile.
 * Gives null when the site is where A is, or when either is outside the terrain layers.
 */
async function estimateSite(layers, a, site) {
  const [station] = site.stations;
  if (geodesicDistance(a, station) < SAME_SPOT) return null; // A is on this station
  const profile = await layers.profile({ from: { lat: a.lat, lon: a.lon }, to: { lat: station.lat, lon: station.lon } });
  if (!profile) return null; // outside Iceland, or at sea
  return site.stations.map((s) => estimateLink(profile, s, state.settings));
}

/**
 * Colour the stations on the layers that are showing by whether they can be worked from point A.
 * Runs again only when A, the settings or the layers showing have changed.
 */
async function refreshSight() {
  const a = state.waypoints[0];
  const shown = sites.filter((site) => state.layersOn.has(site.layer));
  const key = a && shown.length ? `${a.lat},${a.lon},${[...state.layersOn].sort()},${JSON.stringify(state.settings)}` : '';
  if (key === sightFromA.key) return;
  sightFromA.key = key;
  sightFromA.results.clear();
  sightFromA.stations.clear();
  for (const site of sites) site.marker.setIcon(stationIcon());
  el.sightLine.hidden = true;
  if (!key) return;
  try {
    const layers = await openBackground(layersUrl);
    for (const site of shown) {
      const estimates = await estimateSite(layers, a, site);
      if (key !== sightFromA.key) return; // A has moved on meanwhile
      if (!estimates) continue;
      const best = bestOf(estimates);
      sightFromA.results.set(siteKey(site.stations[0]), best);
      site.stations.forEach((station, i) => sightFromA.stations.set(station.id, estimates[i]));
      site.marker.setIcon(stationIcon(best.kind));
      el.sightLine.hidden = false;
    }
  } catch (error) {
    // The app works without this; the stations just keep their plain look.
    console.warn('Could not estimate which stations can be worked', error);
  }
}

// --- look around from point A (Iceland only) -----------------------------------

const LOOK_STYLE_KEY = 'tf5nn-look-style';
const LOOK_STYLES = new Set(['shaded', 'sat', 'osm']);
function readSavedLookStyle() {
  try {
    const saved = localStorage.getItem(LOOK_STYLE_KEY);
    return saved && LOOK_STYLES.has(saved) ? saved : 'shaded';
  } catch {
    return 'shaded';
  }
}

let lookTileStatus = null;
function updateLookCredit() {
  if (!el.lookCredit) return;
  if (!lookAround.hasMesh()) {
    el.lookCredit.textContent = '';
    return;
  }
  const mode = lookAround.getMode();
  if (lookTileStatus && lookTileStatus.mode === mode && lookTileStatus.loaded < lookTileStatus.total) {
    el.lookCredit.textContent = t('look.tilesLoading', lookTileStatus);
    return;
  }
  el.lookCredit.textContent = t(`look.credit.${mode}`);
}

function updateLookStyleButtons() {
  if (!el.lookStyles) return;
  const hasMesh = lookAround.hasMesh();
  el.lookStyles.hidden = !hasMesh;
  const mode = lookAround.getMode();
  for (const btn of el.lookStyles.querySelectorAll('button[data-look-style]')) {
    btn.setAttribute('aria-pressed', String(btn.getAttribute('data-look-style') === mode));
  }
  updateLookCredit();
}

// The terrain is drawn by TF5NN/terrain's shared view.js (3D polar mesh with Shaded 3D / Satellite / OSM,
// falling back to classic view.js bands when mesh() is unavailable or WebGL is absent).
const lookAround = createLookAround(el.lookView, el.lookFacing, {
  viewUrl: () => `${layersUrl}view.js`,
  initialMode: /** @type {'shaded' | 'sat' | 'osm'} */ (readSavedLookStyle()),
  onTileStatus: (info) => {
    lookTileStatus = info;
    updateLookCredit();
  },
});

el.lookStyles?.addEventListener('click', (event) => {
  const btn = event.target instanceof Element ? event.target.closest('button[data-look-style]') : null;
  const style = btn?.getAttribute('data-look-style');
  if (!style || !LOOK_STYLES.has(style)) return;
  try {
    localStorage.setItem(LOOK_STYLE_KEY, style);
  } catch {
    /* private browsing */
  }
  lookAround.setMode(/** @type {'shaded' | 'sat' | 'osm'} */ (style));
  updateLookStyleButtons();
});
updateLookStyleButtons();

/** The last horizon and 3D mesh worked out, so looking again from the same spot is instant. */
let lastHorizon = { key: '', horizon: null };
let lastMesh = { key: '', mesh: null };

/**
 * Get the look-around ready while point A is placed but nobody is looking: start the terrain's
 * worker and fetch the drawing code, so that pressing the button only has the horizon left to do.
 */
function warmLookAround() {
  if (!state.waypoints[0]) return;
  const later = globalThis.requestIdleCallback ?? ((go) => setTimeout(go, 500));
  later(() => {
    loadPlotly().catch(() => {});
    openBackground(layersUrl).catch(() => {});
    lookAround.horizonOptions().catch(() => {});
  });
}

/** Open the view from A: the skyline, with the stations on the layers that are showing, and point B, marked on it. */
async function openLookAround() {
  const [a, b] = state.waypoints;
  if (!a) return;
  el.look.disabled = true;
  el.look.textContent = t('look.reading');
  try {
    const layers = await openBackground(layersUrl);
    if (!(await layers.covers(a.lat, a.lon))) {
      setStatus(() => t('status.lookOutside'), true);
      return;
    }
    const from = { lat: a.lat, lon: a.lon, antennaMetres: state.settings.a.height };
    // What the drawing needs (lookaround.js): the depth of the ground in front of the skyline, and
    // closeDetail, the closest 500 m from the 10 m data with the ground counted from 10 m out, as in
    // Northbound. Without it the nearest 100 m is left out, and on a hilltop or slope the hillside
    // beside the point, which is the real skyline there, goes missing.
    const options = { ...(await lookAround.horizonOptions()), ...from, closeDetail: true };
    const key = JSON.stringify(options);
    if (lastHorizon.key !== key) lastHorizon = { key, horizon: await layers.horizon(options) };
    const { horizon } = lastHorizon;
    // Build the 3D polar mesh in the same worker right after horizon() so it reuses the worker's
    // tile cache with zero extra downloads for shared tiles. Falls back cleanly if mesh() isn't published yet.
    const meshKey = `${layersUrl}|${a.lat.toFixed(6)},${a.lon.toFixed(6)},${state.settings.a.height}`;
    if (typeof layers.mesh === 'function' && lastMesh.key !== meshKey) {
      const built = await layers.mesh(from).catch((err) => {
        console.warn('Could not build 3D terrain mesh; falling back to classic view', err);
        return null;
      });
      if (built) lastMesh = { key: meshKey, mesh: built };
    }
    const mesh = lastMesh.key === meshKey ? lastMesh.mesh : null;
    el.lookNearest.textContent = String(horizon.nearestMetres ?? 100);
    const sightKey = `${a.lat},${a.lon},${[...state.layersOn].sort()},${JSON.stringify(state.settings)}`;
    const reuseSight = sightFromA.key === sightKey;
    const marks = [];
    for (const site of sites.filter((s) => state.layersOn.has(s.layer))) {
      const cached = reuseSight && site.stations.every((s) => sightFromA.stations.has(s.id));
      const estimates = cached ? site.stations.map((s) => sightFromA.stations.get(s.id)) : await estimateSite(layers, a, site);
      if (!estimates) continue;
      const best = bestOf(estimates);
      const label = [...new Set(site.stations.map((s) => s.callsign || s.name))].join(' / ');
      marks.push({ az: best.bearingDegrees, el: best.angleDegrees, label, kind: best.kind });
    }
    let yaw = marks.find((mark) => mark.kind === 'good')?.az ?? 0;
    if (b && geodesicDistance(a, b) >= SAME_SPOT) {
      const seen = await layers.sight({ from, to: { lat: b.lat, lon: b.lon, antennaMetres: state.settings.b.height } });
      if (seen) {
        marks.push({ az: seen.bearingDegrees, el: seen.angleDegrees, label: 'B', kind: 'b' });
        yaw = seen.bearingDegrees;
      }
    }
    el.lookDialog.showModal();
    await lookAround.show(horizon, marks, yaw, mesh);
    updateLookStyleButtons();
  } catch (error) {
    console.warn('Could not open the look-around view', error);
    if (el.lookDialog.open) el.lookDialog.close();
    setStatus(() => t('status.lookFailed'), true);
  } finally {
    el.look.textContent = t('map.look');
    el.look.disabled = state.waypoints.length === 0;
  }
}
el.look.addEventListener('click', openLookAround);
el.lookClose.addEventListener('click', () => el.lookDialog.close());

// --- single-point radio coverage heatmap (Iceland only, opt-in toggle) ----------

const currentTheme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
let coverageInfo = { status: 'off' };

function coverageSetupSummary() {
  const s = state.settings;
  const band = named(`band.${s.band}`, BANDS[s.band].label);
  const describeEnd = (end) => {
    const r = named(`radio.${end.radio}`, RADIOS[end.radio].label);
    const a = named(`antenna.${end.antenna}`, ANTENNAS[end.antenna].label);
    return `${r}, ${a} (${roundTo(end.height, 1)} m)`;
  };
  if (!s.split && s.a.height === s.b.height) return `${band} · ${describeEnd(s.a)}`;
  if (!s.split) return `${band} · A: ${describeEnd(s.a)} → B: ${roundTo(s.b.height, 1)} m`;
  return `${band} · A: ${describeEnd(s.a)} → B: ${describeEnd(s.b)}`;
}

function renderCoverageUi() {
  const on = coverage.active;
  el.coverage.setAttribute('aria-pressed', String(on));
  el.coverage.textContent = coverageInfo.status === 'loading' ? t('coverage.reading') : t('map.coverage');
  const ready = on && coverageInfo.status === 'ready';
  el.coverageLine.hidden = !ready;
  // Let the user set antenna heights and the remote station even when only point A is placed.
  el.bareControls.hidden = !state.shown && !on;
  if (ready) {
    const radius = Math.round(coverageInfo.radiusMetres / 1000);
    const setup = coverageSetupSummary();
    el.coverageNote.textContent = coverageInfo.oneWay
      ? t('coverage.noteOneWay', {
          setup,
          radius,
          direction: t(coverageInfo.oneWay === 'aToB' ? 'dir.aToB' : 'dir.bToA'),
        })
      : t('coverage.note', { setup, radius });
  }
}

const coverage = createCoverage({
  L,
  map,
  layersUrl,
  onState: (info) => {
    coverageInfo = info;
    if (info.status === 'outside') {
      coverage.clear();
      setStatus(() => t('coverage.outside'), true);
      return;
    }
    if (info.status === 'error') {
      coverage.clear();
      setStatus(() => t('coverage.failed'), true);
      return;
    }
    renderCoverageUi();
  },
});

function refreshCoverage() {
  if (!coverage.active) return;
  coverage.update(state.waypoints[0] ?? null, radioFromSettings(), currentTheme());
}

el.coverage.addEventListener('click', () => {
  const a = state.waypoints[0];
  if (!a) return;
  const turningOn = !coverage.active;
  if (turningOn && !state.settings.linkOpen) {
    // Open the radio panel so the user sees and can change the radio/antenna for A and B.
    state.settings.linkOpen = true;
    showSettings();
    if (state.draft) render();
    writeAddress();
  }
  coverage.setActive(turningOn, a, radioFromSettings(), currentTheme());
  renderCoverageUi();
});

// --- place name & station search (IS 50V Örnefni + local stations + coords/grid) ---

const placeSearcher = createPlaceSearcher();
const searchPreview = L.circleMarker([0, 0], {
  radius: 9,
  color: '#267c62',
  weight: 2.5,
  fillColor: '#267c62',
  fillOpacity: 0.2,
  interactive: false,
});
let searchTimer = null;
let searchRun = 0;
let lastSearchItems = [];

function clearSearchPreview() {
  searchPreview.remove();
}

function previewPlace(item) {
  searchPreview.setLatLng([item.lat, item.lon]).addTo(map);
  map.setView([item.lat, item.lon], Math.max(map.getZoom(), 11));
}

function placeFromSearch(item, index) {
  clearSearchPreview();
  if (item.source === 'station' && item.station) {
    useStation(item.station, index);
  } else {
    state.waypoints[index] = { lat: item.lat, lon: item.lon };
    pathChanged();
  }
  map.setView([item.lat, item.lon], Math.max(map.getZoom(), 10));
  el.placeSearch.open = false;
}

function describePlace(item) {
  const parts = [];
  if (item.source === 'station') parts.push(stationKind(item.station) || t('search.station'));
  else if (item.source === 'direct') parts.push(t(item.kind === 'grid' ? 'search.grid' : 'search.coords'));
  else if (item.kind) parts.push(formatPlaceKind(item.kind, lang()));
  if (Number.isFinite(item.ele)) parts.push(`${item.ele} m`);

  const ref = state.waypoints[0] ?? (() => {
    const c = map.getCenter();
    return { lat: c.lat, lon: c.lng };
  })();
  const rel = relativeWhere(ref, item);
  if (rel.km >= 0.5) {
    const dist = rel.km < 10 ? `${rel.km.toFixed(1)} km` : `${Math.round(rel.km)} km`;
    parts.push(`${dist} ${t(`compass.${rel.compass}`)}`);
  }
  parts.push(`${item.lat.toFixed(3)}, ${item.lon.toFixed(3)}`);
  return parts.join(' · ');
}

function renderSearchResults(items) {
  lastSearchItems = items;
  if (items.length === 0) {
    el.placeResults.hidden = true;
    el.placeResults.replaceChildren();
    return;
  }
  const ends = state.waypoints.length === 0 ? [0] : [0, 1];
  el.placeResults.replaceChildren(
    ...items.map((item) => {
      const li = document.createElement('li');
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'place-pick';
      const title = document.createElement('span');
      title.textContent = item.name;
      const meta = document.createElement('span');
      meta.className = 'place-meta';
      meta.textContent = describePlace(item);
      pick.append(title, meta);
      pick.addEventListener('click', () => previewPlace(item));

      const actions = document.createElement('span');
      actions.className = 'place-actions';
      for (const index of ends) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = t('search.set', { end: LABELS[index] });
        btn.addEventListener('click', () => placeFromSearch(item, index));
        actions.append(btn);
      }
      li.append(pick, actions);
      return li;
    }),
  );
  el.placeResults.hidden = false;
}

async function runPlaceSearch() {
  const query = el.placeInput.value.trim();
  const run = ++searchRun;
  if (query.length < 2) {
    renderSearchResults([]);
    el.placeStatus.hidden = true;
    return;
  }
  el.placeStatus.textContent = t('search.loading');
  el.placeStatus.hidden = false;
  try {
    const c = map.getCenter();
    const center = state.waypoints[0] ?? { lat: c.lat, lon: c.lng };
    const items = await placeSearcher.search({ query, stations: state.stations, center, limit: 8 });
    if (run !== searchRun) return;
    renderSearchResults(items);
    if (items.length === 0) {
      el.placeStatus.textContent = t('search.none');
      el.placeStatus.hidden = false;
    } else {
      el.placeStatus.hidden = true;
    }
  } catch (error) {
    if (run !== searchRun) return;
    console.warn('Place search failed', error);
    renderSearchResults([]);
    el.placeStatus.textContent = t('search.failed');
    el.placeStatus.hidden = false;
  }
}

el.placeSearch.addEventListener('toggle', () => {
  if (el.placeSearch.open) {
    el.placeInput.focus();
    if (lastSearchItems.length) renderSearchResults(lastSearchItems);
  } else {
    clearSearchPreview();
  }
});

el.placeInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runPlaceSearch, 100);
});

el.placeInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    el.placeSearch.open = false;
    clearSearchPreview();
  } else if (event.key === 'Enter' && lastSearchItems.length > 0) {
    event.preventDefault();
    previewPlace(lastSearchItems[0]);
  }
});

/** Switch on the station layers with these ids (once the sheet has loaded). */
function showLayers(ids) {
  for (const [id, group] of stationGroups) {
    if (ids.includes(id)) group.addTo(map);
    else group.remove();
  }
}

async function loadStations() {
  try {
    const response = await fetch('data/stations.csv', { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { stations, problems } = readStations(await response.text());
    for (const problem of problems) console.warn('Stations sheet:', problem);
    state.stations = stations;
    for (const layer of stationLayers(stations)) {
      const group = L.layerGroup();
      // Stations at the very same spot (two repeaters on one mast) share a marker, or only the top one could be tapped.
      const spots = new Map();
      for (const station of layer.stations) {
        const key = siteKey(station);
        if (!spots.has(key)) spots.set(key, []);
        spots.get(key).push(station);
      }
      for (const here of spots.values()) {
        const marker = L.marker([here[0].lat, here[0].lon], { icon: stationIcon(), title: here.map(stationLabel).join(' / '), keyboard: true });
        marker.on('click', () => {
          // Sized to the map as it is now, and kept clear of the buttons in its corners; long details scroll.
          const size = map.getSize();
          L.popup({
            minWidth: Math.min(220, size.x - 112),
            maxWidth: Math.min(300, size.x - 112), // the map's width less the zoom buttons and the popup's own edges
            maxHeight: Math.max(150, size.y - 110),
            autoPanPaddingTopLeft: [54, 58],
            autoPanPaddingBottomRight: [10, 26],
            offset: [0, -10],
          })
            .setLatLng(marker.getLatLng())
            .setContent(sitePopup(stationsNear(marker)))
            .openOn(map);
        });
        marker.addTo(group);
        sites.push({ layer: layer.id, marker, stations: here });
      }
      stationGroups.set(layer.id, group);
      overlays.push({ id: layer.id, group });
      layersControl.addOverlay(group, layer.name);
    }
    showLayers(state.layersWanted);
    showStationsLine();
  } catch (error) {
    // The app works without the sheet; there are just no station layers to switch on.
    console.warn('Could not load the stations sheet', error);
  }
}

map.on('overlayadd overlayremove', () => {
  state.layersOn = new Set([...stationGroups].filter(([, group]) => map.hasLayer(group)).map(([id]) => id));
  showLayerNotices();
  writeAddress();
  refreshSight();
});

// --- page address (so a setup can be shared as a link) -----------------------

let lastWrittenHash = '';
const rememberHash = () => {
  lastWrittenHash = location.hash;
};

function writeAddress() {
  const parts = state.waypoints.map(
    (wp, i) => `${LABELS[i].toLowerCase()}=${wp.lat.toFixed(5)},${wp.lon.toFixed(5)}`,
  );
  state.waypoints.forEach((wp, i) => {
    if (wp.station) parts.push(`s${LABELS[i].toLowerCase()}=${encodeURIComponent(wp.station)}`);
  });
  parts.push(...settingsToAddress(state.settings));
  if (background !== 'map') parts.push(`bg=${background}`);
  const layers = state.stations.length ? [...state.layersOn] : state.layersWanted;
  if (layers.length) parts.push(`layers=${layers.map(encodeURIComponent).join(',')}`);
  history.replaceState(null, '', `#${parts.join('&')}`);
  rememberHash();
}

function readAddress() {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  const waypoints = [];
  for (const label of LABELS) {
    const match = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(params.get(label.toLowerCase()) ?? '');
    if (!match) break;
    const lat = Number(match[1]);
    const lon = Number(match[2]);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) break;
    const station = params.get(`s${label.toLowerCase()}`);
    waypoints.push(station ? { lat, lon, station } : { lat, lon });
  }
  return {
    waypoints,
    settings: settingsFromAddress(params),
    background: params.get('bg') ?? 'map',
    layers: (params.get('layers') ?? '').split(',').filter(Boolean),
  };
}

// --- small helpers -------------------------------------------------------------

// The message under the profile. It is given as a little function that writes the words, so it
// can be written again in the other language when the EN / IS switch is pressed.
let statusWords = () => '';
function setStatus(words, problem = false) {
  statusWords = typeof words === 'function' ? words : () => words;
  el.status.textContent = statusWords();
  el.status.classList.toggle('problem', problem);
}

const fmtDistance = (m) => (m < 1000 ? `${m.toFixed(0)} m` : `${(m / 1000).toFixed(2)} km`);
const fmtHeight = (h) => (Number.isFinite(h) ? `${Math.round(h)} m` : t('readout.noData'));
const fmtMB = (bytes) => `${(bytes / 1e6).toFixed(bytes < 10e6 ? 1 : 0)} MB`;
const fmtDb = (db) => `${db.toFixed(1)} dB`;
const signed = (n, digits = 1) => `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(digits)}`;
const isCancel = (error) => error?.name === 'AbortError' || /abort/i.test(String(error?.message ?? ''));
const SOURCE_WORDS = { [FROM_10M]: 'source.10m', [FROM_2M]: 'source.2m', [FROM_FILL]: 'source.fill' };

const radioFromSettings = () => resolveRadio(state.settings);

// --- drawing the result ----------------------------------------------------------

/** Work everything out from the terrain loaded so far and put it on screen. */
function render() {
  const track = composeTrack(state.draft, state.stretches);
  const n = track.distance.length;
  // Heights above sea level (the files hold heights above the ellipsoid).
  const ground = new Float32Array(n);
  for (let i = 0; i < n; i++) ground[i] = track.height[i] - seaLevelOffset(track.lat[i], track.lon[i]);

  const km = Array.from(track.distance, (d) => d / 1000);
  const endsKnown = Number.isFinite(ground[0]) && Number.isFinite(ground[n - 1]);
  const link = endsKnown ? linkEstimate({ distances: track.distance, ground, radio: radioFromSettings() }) : null;
  state.shown = { track, ground, link };

  const linkOpen = state.settings.linkOpen;
  const showFresnel = linkOpen && state.settings.fresnel;
  el.chart.hidden = false;
  el.readout.hidden = false;
  el.legend.hidden = !link;
  el.legendFresnel.hidden = !showFresnel;
  el.legendGrazing.hidden = !linkOpen;
  el.bareControls.hidden = false;

  const view = link
    ? {
        km,
        terrain: link.path.terrain,
        los: link.path.los,
        fresnel: link.path.fresnel,
        status: link.path.status,
        showFresnel,
        showGrazing: linkOpen,
        // The loss labels on the ridges belong with the Fresnel zone: detail for those who ask for it.
        edges: showFresnel
          ? link.diffraction.edges.map((e) => ({ km: e.distance / 1000, height: e.height, loss: e.loss }))
          : [],
        masts: { baseA: ground[0], tipA: link.path.tipA, baseB: ground[n - 1], tipB: link.path.tipB },
      }
    : { km, terrain: ground };

  idleReadout();
  state.compact = isCompact(el.chart);
  if (globalThis.Plotly) {
    drawProfile(globalThis.Plotly, el.chart, view, {
    onHover: (index) => {
      if (index >= n) return;
      el.readout.classList.remove('idle');
      hoverDot.setLatLng([track.lat[index], track.lon[index]]).addTo(map);
      let text = t('readout.at', { distance: fmtDistance(track.distance[index]), height: fmtHeight(ground[index]) });
      if (link && index > 0 && index < n - 1 && Number.isFinite(ground[index])) {
        const c = link.path.clearance[index];
        text += c >= 0 ? t('readout.below', { metres: c.toFixed(0) }) : t('readout.above', { metres: (-c).toFixed(0) });
        if (showFresnel && c >= 0 && link.path.fresnel[index] > 0) {
          text += t('readout.fresnel', { percent: ((c / link.path.fresnel[index]) * 100).toFixed(0) });
        }
      }
      if (SOURCE_WORDS[track.source[index]]) text += ` · ${t(SOURCE_WORDS[track.source[index]])}`;
      el.readout.textContent = text;
    },
    onLeave: () => {
      hoverDot.remove();
      idleReadout();
    },
  });
  }

  if (link) drawProblemsOnMap(track, link.path.status, linkOpen);
  else problemLines.clearLayers();
  showLinkResults();
}

const fingers = globalThis.matchMedia?.('(pointer: coarse)').matches;
/** Nothing is being read off the profile: say how to. */
function idleReadout() {
  el.readout.classList.add('idle');
  el.readout.textContent = fingers ? t('readout.finger') : t('readout.pointer');
}

/** Fill in the radio link panel (it may be closed; the numbers are kept ready either way). */
function showLinkResults() {
  const shown = state.shown;
  el.verdictBox.className = 'verdict-box';
  const blank = () => {
    for (const id of ['r-verdict', 'r-margin', 'r-received', 'r-fsl', 'r-diffraction', 'r-distance']) $(id).textContent = '–';
    el.linkNote.textContent = '';
  };
  if (!shown) {
    blank();
    el.linkNote.textContent = t('note.place');
    return;
  }
  const { track, link } = shown;
  if (!link) {
    blank();
    $('r-distance').textContent = fmtDistance(track.total);
    return;
  }
  $('r-distance').textContent = fmtDistance(track.total);
  $('r-verdict').textContent = named(`verdict.${link.verdict.key}`, link.verdict.word);
  el.verdictBox.classList.add(link.verdict.key);
  $('r-margin').textContent = Number.isFinite(link.margin) ? `${signed(link.margin)} dB` : '–';
  $('r-received').textContent = Number.isFinite(link.received) ? `${signed(link.received)} dBm` : '–';
  $('r-fsl').textContent = fmtDb(link.freeSpaceLoss);
  const edges = link.diffraction.edges.length;
  $('r-diffraction').textContent =
    link.terrainLoss === 0
      ? t('result.none')
      : link.terrainMethod === 'edges'
        ? t(edges > 1 ? 'result.edges' : 'result.edge', { loss: fmtDb(link.terrainLoss), count: edges })
        : fmtDb(link.terrainLoss);

  const notes = [];
  if (link.oneWay) {
    notes.push(t('note.oneWay', { direction: t(link.oneWay === 'aToB' ? 'dir.aToB' : 'dir.bToA') }));
  }
  if (link.twoWayDiffers) {
    const [weak, other] = link.weaker === 'aToB' ? [t('dir.aToB'), link.bToA] : [t('dir.bToA'), link.aToB];
    notes.push(t('note.weaker', { direction: weak, spare: fmtDb(other.margin - link.margin) }));
  }
  if (link.terrainMethod === 'allowance') {
    const b = link.bullington;
    const sph = link.deltaBullington?.delta ?? 0;
    if (sph >= 0.1) {
      notes.push(
        t('note.spherical', {
          ridge: fmtDb(b.knifeEdge),
          allowance: fmtDb(b.allowance),
          earth: fmtDb(sph),
        }),
      );
    } else {
      notes.push(t('note.allowance', { ridge: fmtDb(b.knifeEdge), allowance: fmtDb(b.allowance) }));
    }
  }
  el.linkNote.textContent = notes.join(' ');
}

function hideProfile() {
  state.shown = null;
  el.chart.hidden = true;
  el.readout.hidden = true;
  el.legend.hidden = true;
  el.bareControls.hidden = !coverage.active;
  el.readout.textContent = '';
  el.loadDetail.hidden = true;
  hoverDot.remove();
  problemLines.clearLayers();
  if (globalThis.Plotly) clearProfile(globalThis.Plotly, el.chart);
  showLinkResults();
}

function explainNoData(problems) {
  return t(problems.blocked > 0 ? 'status.noReach' : 'status.noData');
}

function dataSummary() {
  const { track } = state.shown;
  const count = (code) => track.source.reduce((sum, s) => sum + (s === code ? 1 : 0), 0);
  const fine = count(FROM_2M);
  const filled = count(FROM_FILL);
  const covered = mergeStretches(state.stretches.map((s) => [s.from, s.to])).reduce((sum, [f, t]) => sum + (t - f), 0);
  let text = t('summary.samples', { count: fmtCount(track.distance.length) });
  if (fine > 0) text += t('summary.fine', { distance: fmtDistance(covered) });
  else text += t('summary.coarse');
  if (filled > 0) text += t('summary.filled', { count: fmtCount(filled) });
  return text;
}

// --- the main sequence -----------------------------------------------------------

/** Above the profile: what to do next. */
function showHint() {
  el.hint.hidden = state.waypoints.length >= 2;
  el.hint.textContent = t(state.waypoints.length === 1 ? 'hint.placeB' : 'hint.start');
}

/** The waypoints changed: forget the old terrain and start over. */
function pathChanged() {
  syncMarkers();
  showStationsLine();
  el.swap.disabled = state.waypoints.length < 2;
  el.clear.disabled = state.waypoints.length === 0;
  el.look.disabled = state.waypoints.length === 0;
  el.coverage.disabled = state.waypoints.length === 0;
  if (state.waypoints.length === 0) coverage.clear();
  else refreshCoverage();
  showHint();
  state.draft = null;
  state.stretches = [];
  state.approved = false;
  hideProfile();
  return update();
}

/** Something changed (waypoints or settings): bring the screen up to date. */
async function update() {
  writeAddress();
  refreshSight();
  warmLookAround();
  // Anything still downloading for the old situation is no longer wanted.
  state.controller?.abort();
  state.run += 1;
  state.pending = false;
  el.loadDetail.hidden = true;
  if (state.waypoints.length < 2) {
    setStatus('');
    return;
  }

  const run = state.run;
  const controller = new AbortController();
  state.controller = controller;
  const [a, b] = state.waypoints;
  const stillCurrent = () => run === state.run;

  if (geodesicDistance(a, b) < 20) {
    setStatus(() => t('status.tooClose'), true);
    return;
  }

  try {
    // 1. Draft from the 10 m layer (only when the path itself changed).
    if (!state.draft) {
      setStatus(() => t('status.draft'));
      // In Iceland the draft comes from the shared terrain layers: the same 10 m data in much
      // smaller pieces. Anywhere else, or if they cannot be reached, it is read from ArcticDEM.
      let draft = null;
      if (draftSource !== 'arcticdem') {
        try {
          draft = await ownDraft({ layers: await openLayers(layersUrl), a, b, maxSamples: DRAFT_MAX_SAMPLES });
        } catch (error) {
          console.warn('The terrain layers could not give the draft; reading ArcticDEM instead', error);
        }
        if (!stillCurrent()) return;
      }
      if (!draft) {
        const terrain = await getTerrain();
        if (!stillCurrent()) return;
        draft = await buildProfile({
          terrain,
          a,
          b,
          layerId: '10m',
          maxSamples: DRAFT_MAX_SAMPLES,
          signal: controller.signal,
        });
      }
      if (!stillCurrent()) return;
      // Holes in the draft are filled from the 32 m layer.
      if (draft.coverage < 1) {
        const terrain = await getTerrain();
        if (!stillCurrent()) return;
        const coarse = await buildProfile({
          terrain,
          a,
          b,
          layerId: '32m',
          maxSamples: DRAFT_MAX_SAMPLES,
          signal: controller.signal,
        });
        if (!stillCurrent()) return;
        fillGaps(draft, coarse);
        if (coarse.problems.blocked > 0) draft.problems.blocked += coarse.problems.blocked;
      }
      if (!heightRange(draft.heights)) {
        setStatus(() => explainNoData(draft.problems), true);
        return;
      }
      state.draft = draft;
    }
    await loadPlotly();
    if (!stillCurrent()) return;
    render();
    if (!state.shown.link) {
      setStatus(() => t('status.noEnds'), true);
      return;
    }

    // 2 and 3. Load 2 m data where it matters, then look again.
    if (state.settings.detail === '10m') {
      setStatus(() => t('status.done10m', { summary: dataSummary() }));
      return;
    }
    const terrain = await getTerrain();
    if (!stillCurrent()) return;
    for (let pass = 0; pass < DETAIL_PASSES; pass++) {
      const { track, link } = state.shown;
      const wanted =
        state.settings.detail === 'full'
          ? [[0, track.total]]
          : detailStretches({ distances: track.distance, path: link.path, diffraction: link.diffraction });
      const have = state.stretches.map((s) => [s.from, s.to]);
      const missing = subtractStretches(wanted, have);
      if (missing.length === 0) break;

      const spacing = detailSpacing(wanted, state.draft.heights.length, state.settings.maxSamples);
      const sets = missing.map(([from, to]) => stretchSamples(a, b, track.total, from, to, spacing));
      const grid = sets.flatMap((s) => s.grid);

      if (pass === 0) setStatus(() => t('status.checking'));
      const cost = await terrain.estimate('2m', grid, { signal: controller.signal });
      if (!stillCurrent()) return;
      if (cost.blocks === 0) {
        setStatus(() => t('status.no2m', { summary: dataSummary() }));
        return;
      }
      if (cost.bytesToFetch > AUTO_DETAIL_BYTES && !state.approved) {
        const size = () => t('status.about', { size: fmtMB(cost.bytesToFetch) });
        state.pending = true;
        state.pendingSize = size;
        el.loadDetail.textContent = t('detail.loadSize', { size: size() });
        el.loadDetail.hidden = false;
        setStatus(() => t('status.large', { size: size() }));
        return;
      }

      setStatus(() => t('status.loading'));
      const result = await terrain.sample('2m', grid, {
        signal: controller.signal,
        onProgress: (done, total) => {
          if (stillCurrent()) setStatus(() => t('status.loadingBlocks', { done, total }));
        },
      });
      if (!stillCurrent()) return;
      let offset = 0;
      for (const set of sets) {
        const count = set.distance.length;
        state.stretches.push({
          from: set.from,
          to: set.to,
          distance: set.distance,
          lat: set.lat,
          lon: set.lon,
          height: result.heights.subarray(offset, offset + count),
        });
        offset += count;
      }
      render();
    }
    setStatus(() => t('status.done', { summary: dataSummary() }));
  } catch (error) {
    if (isCancel(error) || !stillCurrent()) return;
    console.error(error);
    const shown = Boolean(state.draft);
    setStatus(() => t('status.failed', { error: error.message ?? error, more: shown ? t('status.soFar') : '' }).trim(), true);
  }
}

// --- station choices -----------------------------------------------------------------

const roundTo = (n, digits) => String(Math.round(n * 10 ** digits) / 10 ** digits);

function fillSelect(select, entries, value) {
  select.replaceChildren(
    ...entries.map(([id, label]) => {
      const option = document.createElement('option');
      option.value = id;
      option.textContent = label;
      return option;
    }),
  );
  select.value = value;
}

const antennaLabel = (id, a) => `${named(`antenna.${id}`, a.label)} (${a.gain > 0 ? '+' : a.gain < 0 ? '−' : ''}${Math.abs(a.gain)} dBi)`;
const showPower = (watts) =>
  state.settings.powerUnit === 'W' ? roundTo(watts, 4) : watts > 0 ? roundTo(wattsToDbm(watts), 1) : '';

/** Put the current choices and their numbers on the page. */
function showSettings() {
  const s = state.settings;
  const radio = resolveRadio(s);

  $('height-a').value = roundTo(s.a.height, 2);
  $('height-b').value = roundTo(s.b.height, 2);

  el.linkPanel.hidden = !s.linkOpen;
  el.linkToggle.textContent = t(s.linkOpen ? 'link.hide' : 'link.open');
  el.linkToggle.setAttribute('aria-expanded', String(s.linkOpen));
  el.linkToggle.classList.toggle('primary', !s.linkOpen);

  fillSelect($('band'), Object.entries(BANDS).map(([id, b]) => [id, named(`band.${id}`, b.label)]), s.band);
  const radios = radiosFor(s.band).map(([id, r]) => [id, named(`radio.${id}`, r.label)]);
  const antennas = antennasFor(s.band).map(([id, a]) => [id, antennaLabel(id, a)]);
  fillSelect($('radio-a'), radios, s.a.radio);
  fillSelect($('antenna-a'), antennas, s.a.antenna);
  fillSelect($('radio-b'), radios, s.b.radio);
  fillSelect($('antenna-b'), antennas, s.b.antenna);
  $('split').checked = s.split;
  $('fresnel').checked = s.fresnel;
  $('radio-a-label').textContent = t(s.split ? 'field.radioA' : 'field.radio');
  $('antenna-a-label').textContent = t(s.split ? 'field.antennaA' : 'field.antenna');
  for (const node of document.querySelectorAll('.split-only')) node.hidden = !s.split;
  // "Transmit power", or "Transmit power at A" when the two ends differ.
  for (const node of document.querySelectorAll('.a-word')) node.textContent = t(s.split ? `${node.dataset.word}A` : node.dataset.word);

  // Advanced: the figures in use, whether they came from the lists or were typed by hand.
  const values = {
    freq: roundTo(radio.freqMHz, 4),
    'gain-a': roundTo(radio.gainA, 2),
    'gain-b': roundTo(radio.gainB, 2),
    'cable-a': roundTo(radio.cableA, 2),
    'cable-b': roundTo(radio.cableB, 2),
    'sens-a': roundTo(radio.sensA, 1),
    'sens-b': roundTo(radio.sensB, 1),
    'power-a': showPower(radio.powerA),
    'power-b': showPower(radio.powerB),
    'max-samples': String(s.maxSamples),
    k: roundTo(s.k, 2),
  };
  for (const [id, value] of Object.entries(values)) {
    $(id).value = value;
    $(id).classList.remove('invalid');
  }
  el.powerUnit.value = s.powerUnit;
  $('detail').value = s.detail;
  const lora = Boolean(radio.lora);
  for (const node of document.querySelectorAll('.lora-only')) node.hidden = !lora;
  if (lora) {
    $('sf').value = String(radio.lora.sf);
    $('bw').value = String(radio.lora.bw);
  }
  $('sens-a').disabled = lora;
  $('sens-b').disabled = lora;
  el.sensNote.textContent = t(lora ? 'sens.lora' : 'sens.fm');
}

let settingsTimer = null;
/** A setting changed: redo the sums shortly (so typing a number does not redo them per keystroke). */
function settingsChanged() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => {
    refreshCoverage();
    if (state.draft) update();
    else {
      writeAddress();
      refreshSight();
    }
  }, 250);
}

function readNumber(input, isValid) {
  const value = Number(input.value);
  const ok = input.value.trim() !== '' && Number.isFinite(value) && isValid(value);
  input.classList.toggle('invalid', !ok);
  return ok ? value : null;
}

/** Forget hand-typed figures that a fresh choice from a list should replace. */
function dropOverrides(names) {
  for (const name of names) delete state.settings.overrides[name];
}

// Antenna heights: always visible, because the line of sight depends on them.
for (const [id, end] of [['height-a', 'a'], ['height-b', 'b']]) {
  $(id).addEventListener('input', () => {
    const value = readNumber($(id), (v) => v >= 0 && v <= 1000);
    if (value === null) return;
    state.settings[end].height = value;
    settingsChanged();
  });
}

el.linkToggle.addEventListener('click', () => {
  state.settings.linkOpen = !state.settings.linkOpen;
  showSettings();
  if (state.draft) render();
  writeAddress();
  if (state.settings.linkOpen) el.linkPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

$('band').addEventListener('change', () => {
  const previous = state.settings;
  state.settings = settingsForBand($('band').value, previous);
  // A height that was set by hand is about the place, not the radio: keep it.
  // One still on the old band's starting figure makes way for the new band's.
  const before = bandStart(previous.band);
  for (const end of ['a', 'b']) {
    if (previous[end].height !== before[end].height) state.settings[end].height = previous[end].height;
  }
  showSettings();
  settingsChanged();
});

for (const [end, letter] of [['a', 'A'], ['b', 'B']]) {
  $(`radio-${end}`).addEventListener('change', () => {
    state.settings[end].radio = $(`radio-${end}`).value;
    dropOverrides([`power${letter}`, `sens${letter}`]);
    if (end === 'a') dropOverrides(['freqMHz', 'sf', 'bw']);
    if (!state.settings.split) state.settings = mirrorStations(state.settings);
    showSettings();
    settingsChanged();
  });
  $(`antenna-${end}`).addEventListener('change', () => {
    state.settings[end].antenna = $(`antenna-${end}`).value;
    dropOverrides([`gain${letter}`]);
    if (!state.settings.split) state.settings = mirrorStations(state.settings);
    showSettings();
    settingsChanged();
  });
}

$('split').addEventListener('change', () => {
  state.settings.split = $('split').checked;
  // Either way B starts as a copy of A: switching on gives a copy to change, switching off ties them again.
  state.settings = mirrorStations(state.settings);
  showSettings();
  settingsChanged();
});

$('fresnel').addEventListener('change', () => {
  state.settings.fresnel = $('fresnel').checked;
  if (state.draft) render();
  writeAddress();
});

for (const [id, name] of Object.entries(OVERRIDE_FIELDS)) {
  $(id).addEventListener('input', () => {
    const value = readNumber($(id), (v) => validOverride(name, v));
    if (value === null) return;
    state.settings.overrides[name] = value;
    settingsChanged();
  });
}

for (const [id, name] of Object.entries(POWER_FIELDS)) {
  $(id).addEventListener('input', () => {
    const inWatts = state.settings.powerUnit === 'W';
    const value = readNumber($(id), (v) => validOverride(name, inWatts ? v : dbmToWatts(v)));
    if (value === null) return;
    state.settings.overrides[name] = inWatts ? value : dbmToWatts(value);
    settingsChanged();
  });
}

el.powerUnit.addEventListener('change', () => {
  state.settings.powerUnit = el.powerUnit.value;
  showSettings(); // same power, shown in the other unit
  writeAddress();
});

for (const id of ['sf', 'bw']) {
  $(id).addEventListener('change', () => {
    state.settings.overrides[id] = Number($(id).value);
    showSettings();
    settingsChanged();
  });
}

$('max-samples').addEventListener('input', () => {
  const value = readNumber($('max-samples'), (v) => v >= 2000 && v <= 200000);
  if (value === null) return;
  state.settings.maxSamples = Math.round(value);
  settingsChanged();
});

$('k').addEventListener('input', () => {
  const value = readNumber($('k'), (v) => v >= 0.5 && v <= 10);
  if (value === null) return;
  state.settings.k = value;
  settingsChanged();
});

$('detail').addEventListener('change', () => {
  state.settings.detail = $('detail').value;
  settingsChanged();
});

// --- buttons ---------------------------------------------------------------------

el.loadDetail.addEventListener('click', () => {
  if (!state.pending) return;
  state.approved = true;
  update();
});

el.clear.addEventListener('click', () => {
  state.waypoints = [];
  pathChanged();
});

// Share: the page address already holds the points and every setting, so sharing is handing over the address.
let shareTimer = null;
function shareSaid(text) {
  el.share.textContent = text;
  clearTimeout(shareTimer);
  shareTimer = setTimeout(() => {
    el.share.textContent = t('map.share');
  }, 2500);
}
el.share.addEventListener('click', async () => {
  writeAddress();
  const url = location.href;
  // Phones have their own share sheet (messages, mail, ...). Elsewhere the link is copied.
  if (fingers && navigator.share) {
    try {
      await navigator.share({ title: 'Sightline', text: t('share.text'), url });
      return;
    } catch (error) {
      if (error?.name === 'AbortError') return; // closed the share sheet: nothing to do
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    shareSaid(t('share.copied'));
  } catch {
    shareSaid(t('share.manual'));
  }
});

el.swap.addEventListener('click', () => {
  state.waypoints.reverse();
  const s = state.settings;
  // The stations travel with their points.
  [s.a, s.b] = [s.b, s.a];
  for (const key of ['power', 'gain', 'cable', 'sens']) {
    const [fromA, fromB] = [s.overrides[`${key}A`], s.overrides[`${key}B`]];
    delete s.overrides[`${key}A`];
    delete s.overrides[`${key}B`];
    if (fromB !== undefined) s.overrides[`${key}A`] = fromB;
    if (fromA !== undefined) s.overrides[`${key}B`] = fromA;
  }
  showSettings();
  pathChanged();
});

el.locate.addEventListener('click', () => {
  if (!navigator.geolocation) {
    setStatus(() => t('status.noGeo'), true);
    return;
  }
  setStatus(() => t('status.finding'));
  navigator.geolocation.getCurrentPosition(
    (position) => {
      const here = { lat: position.coords.latitude, lon: position.coords.longitude };
      // With both points placed, "my location" replaces A.
      if (state.waypoints.length >= 2) state.waypoints[0] = here;
      else state.waypoints.push(here);
      map.setView([here.lat, here.lon], Math.max(map.getZoom(), 11));
      pathChanged();
    },
    (error) => setStatus(() => t('status.geoFailed', { error: error.message }), true),
    { enableHighAccuracy: true, timeout: 15000 },
  );
});

el.aboutOpen.addEventListener('click', () => el.about.showModal());

// Turning a phone changes the room the chart has: redraw it with the margins that fit.
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.shown && state.draft && isCompact(el.chart) !== state.compact) render();
  }, 200);
});

window.addEventListener('hashchange', () => {
  if (location.hash === lastWrittenHash) return; // our own update, not a pasted link
  start(readAddress());
});

// --- start -----------------------------------------------------------------------

function start({ waypoints, settings, background: wanted, layers }) {
  state.waypoints = waypoints;
  state.settings = settings;
  showBackground(wanted);
  state.layersWanted = layers;
  showLayers(layers);
  showSettings();
  if (waypoints.length === 2) {
    map.fitBounds(
      [
        [waypoints[0].lat, waypoints[0].lon],
        [waypoints[1].lat, waypoints[1].lon],
      ],
      { padding: [40, 40], maxZoom: 14 },
    );
  } else if (waypoints.length === 1) {
    map.setView([waypoints[0].lat, waypoints[0].lon], 11);
  }
  pathChanged().then(rememberHash);
}

start(readAddress());
loadStations();

// Handy when testing from the browser's console.
// The chart takes its colours in script, so it is drawn again when the theme changes.
document.addEventListener('themechange', () => {
  if (state.shown) render();
  coverage.recolor(currentTheme());
});

// The EN / IS switch was pressed. js/i18n.js has already changed the fixed text; this writes
// again everything the script put on the page itself, without loading anything again.
document.addEventListener('langchange', () => {
  map.closePopup(); // a station's card is in the old language; tapping the station again opens a new one
  buildLayersControl();
  showHint();
  showStationsLine();
  showLayerNotices();
  showSettings();
  renderCoverageUi();
  if (el.placeSearch.open && lastSearchItems.length) renderSearchResults(lastSearchItems);
  if (state.shown && state.draft) render();
  else showLinkResults();
  if (!el.loadDetail.hidden && state.pendingSize) el.loadDetail.textContent = t('detail.loadSize', { size: state.pendingSize() });
  if (!el.look.disabled) el.look.textContent = t('map.look');
  try {
    el.status.textContent = statusWords();
  } catch (error) {
    // The message was about a result that has since gone: the next step writes a new one.
  }
  lookAround.refresh();
  updateLookCredit();
});

globalThis.sightline = {
  state,
  get terrain() {
    return terrainInstance;
  },
  map,
  sightFromA,
  coverage,
  lookAround,
};
