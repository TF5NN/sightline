// The radio maths: Earth curvature, the Fresnel zone, how much terrain gets
// in the way, and the link budget.
//
// Pure functions. Nothing in here knows about maps, files or the page: it is
// handed distances, heights and settings, and hands back numbers. That keeps
// every formula checkable against a hand calculation (see test/radio.test.mjs).
//
// Units throughout: metres, MHz, dB, dBm, watts.

import { MEAN_EARTH_RADIUS } from './geo.js';

const SPEED_OF_LIGHT = 299_792_458; // metres per second

/** Radio waves bend slightly towards the ground, as if the Earth were 4/3 its real size. */
export const STANDARD_K = 4 / 3;

/** Terrain closer to the line of sight than this share of the Fresnel radius starts to cost signal. */
export const CLEARANCE_RULE = 0.6;

/**
 * 2 m data is only worth fetching where the Fresnel zone is narrower than this
 * many metres. Finer data sharpens heights by a few metres at most, which only
 * matters when the zone itself is small.
 */
export const DETAIL_FRESNEL_LIMIT = 75;

export const STATUS_CLEAR = 0;
export const STATUS_GRAZING = 1; // terrain inside 60% of the Fresnel zone
export const STATUS_BLOCKED = 2; // terrain above the line of sight

export function wavelength(freqMHz) {
  return SPEED_OF_LIGHT / (freqMHz * 1e6);
}

/** Radius of the first Fresnel zone at a point d1 from one end and d2 from the other. */
export function fresnelRadius(freqMHz, d1, d2) {
  const total = d1 + d2;
  if (total <= 0 || d1 <= 0 || d2 <= 0) return 0;
  return Math.sqrt((wavelength(freqMHz) * d1 * d2) / total);
}

/** How far the curved Earth rises into a straight path, d1 from one end and d2 from the other. */
export function earthBulge(d1, d2, k = STANDARD_K) {
  return (d1 * d2) / (2 * k * MEAN_EARTH_RADIUS);
}

/** Loss with nothing in the way, in dB. */
export function freeSpaceLoss(freqMHz, distance) {
  if (distance <= 0) return 0;
  return 32.45 + 20 * Math.log10(freqMHz) + 20 * Math.log10(distance / 1000);
}

/**
 * The "v" number that knife-edge diffraction is worked out from.
 * h is how far the obstacle's top is above the line of sight (negative = below).
 */
export function diffractionParameter(freqMHz, h, d1, d2) {
  if (d1 <= 0 || d2 <= 0) return -Infinity;
  return h * Math.sqrt((2 * (d1 + d2)) / (wavelength(freqMHz) * d1 * d2));
}

/**
 * Loss over a single sharp ridge, in dB (the standard ITU-R P.526 approximation).
 * Zero when the ridge is well below the line of sight; 6 dB when it just touches it.
 */
export function knifeEdgeLoss(v) {
  if (!(v > -0.78)) return 0;
  return 6.9 + 20 * Math.log10(Math.sqrt((v - 0.1) ** 2 + 1) + v - 0.1);
}

export const wattsToDbm = (watts) => 10 * Math.log10(watts * 1000);
export const dbmToWatts = (dbm) => 10 ** (dbm / 10) / 1000;

// Signal-to-noise ratio a LoRa receiver needs at each spreading factor, in dB
// (from the Semtech SX126x datasheet).
const LORA_REQUIRED_SNR = { 5: -2.5, 6: -5, 7: -7.5, 8: -10, 9: -12.5, 10: -15, 11: -17.5, 12: -20 };

/**
 * The weakest signal a LoRa receiver can decode, in dBm.
 * Thermal noise in the bandwidth, plus the receiver's own noise, plus the
 * signal-to-noise ratio the spreading factor needs.
 */
export function loraSensitivity(spreadingFactor, bandwidthKHz, noiseFigure = 6) {
  const snr = LORA_REQUIRED_SNR[spreadingFactor];
  if (snr === undefined) throw new Error(`Unsupported spreading factor: ${spreadingFactor}`);
  return -174 + 10 * Math.log10(bandwidthKHz * 1000) + noiseFigure + snr;
}

/**
 * Compare a terrain profile with the radio path above it.
 *
 * distances: metres from A for each sample (rising; need not be evenly spaced)
 * ground:    real ground height at each sample (NaN where there is no data)
 * Returns, for each sample:
 *   terrain   - ground with the Earth's bulge added (what the radio path "sees")
 *   los       - height of the straight line between the antenna tips
 *   fresnel   - radius of the first Fresnel zone
 *   clearance - los minus terrain (negative = blocked)
 *   status    - clear, grazing or blocked
 */
export function analysePath({ distances, ground, heightA, heightB, freqMHz, k = STANDARD_K }) {
  const n = distances.length;
  const total = distances[n - 1];
  const terrain = new Float64Array(n);
  const los = new Float64Array(n);
  const fresnel = new Float64Array(n);
  const clearance = new Float64Array(n);
  const status = new Uint8Array(n);

  const tipA = ground[0] + heightA;
  const tipB = ground[n - 1] + heightB;

  let worstRatio = Infinity; // smallest clearance as a share of the Fresnel radius
  let worstIndex = -1;
  const counts = [0, 0, 0];

  for (let i = 0; i < n; i++) {
    const d1 = distances[i];
    const d2 = total - d1;
    terrain[i] = ground[i] + earthBulge(d1, d2, k);
    los[i] = tipA + ((tipB - tipA) * d1) / total;
    fresnel[i] = fresnelRadius(freqMHz, d1, d2);
    clearance[i] = los[i] - terrain[i];
    if (Number.isNaN(ground[i]) || i === 0 || i === n - 1) {
      status[i] = STATUS_CLEAR; // the ends are the antennas themselves; holes can't be judged
      continue;
    }
    if (clearance[i] < 0) status[i] = STATUS_BLOCKED;
    else if (clearance[i] < CLEARANCE_RULE * fresnel[i]) status[i] = STATUS_GRAZING;
    else status[i] = STATUS_CLEAR;
    counts[status[i]] += 1;
    const ratio = fresnel[i] > 0 ? clearance[i] / fresnel[i] : Infinity;
    if (ratio < worstRatio) {
      worstRatio = ratio;
      worstIndex = i;
    }
  }

  const overall = counts[STATUS_BLOCKED] > 0 ? STATUS_BLOCKED : counts[STATUS_GRAZING] > 0 ? STATUS_GRAZING : STATUS_CLEAR;
  return { total, tipA, tipB, terrain, los, fresnel, clearance, status, overall, worstRatio, worstIndex };
}

/**
 * The sample that obstructs a straight line the most, between two samples.
 * The line runs from height hFrom at index `from` to height hTo at index `to`.
 * Samples inside the two "keep out" stretches next to the ends are skipped.
 */
function worstEdge(distances, terrain, freqMHz, from, to, hFrom, hTo, guard) {
  const dFrom = distances[from];
  const span = distances[to] - dFrom;
  let best = null;
  for (let i = from + 1; i < to; i++) {
    const d1 = distances[i] - dFrom;
    const d2 = span - d1;
    if (d1 < guard || d2 < guard || Number.isNaN(terrain[i])) continue;
    const line = hFrom + ((hTo - hFrom) * d1) / span;
    const v = diffractionParameter(freqMHz, terrain[i] - line, d1, d2);
    if (!best || v > best.v) best = { index: i, v };
  }
  if (!best) return null;
  return { ...best, loss: knifeEdgeLoss(best.v), distance: distances[best.index], height: terrain[best.index] };
}

/**
 * Diffraction loss over the terrain, by the Deygout method limited to three
 * edges: the worst obstacle on the whole path, then the worst one on each
 * side of it, each treated as a sharp ridge.
 *
 * A real hill is rounder than a knife edge, and its shoulders sit right next
 * to its top. Counting those shoulders as extra ridges would charge for the
 * same hill twice, so side edges must be at least `guard` metres from the
 * main one (by default 1% of the path, and never less than 100 m).
 *
 * Returns the edges that cost signal, most important first, and the total.
 *
 * @param {{ distances: ArrayLike<number>, terrain: ArrayLike<number>, tipA: number, tipB: number, freqMHz: number, guard?: number }} options
 */
export function diffractionLoss({ distances, terrain, tipA, tipB, freqMHz, guard }) {
  const last = distances.length - 1;
  const total = distances[last];
  const keepOut = guard ?? Math.max(100, total * 0.01);

  const main = worstEdge(distances, terrain, freqMHz, 0, last, tipA, tipB, 0);
  if (!main || main.loss <= 0) return { total: 0, edges: [] };

  const edges = [{ ...main, role: 'main' }];
  const before = worstEdge(distances, terrain, freqMHz, 0, main.index, tipA, main.height, keepOut);
  if (before && before.loss > 0) edges.push({ ...before, role: 'before' });
  const after = worstEdge(distances, terrain, freqMHz, main.index, last, main.height, tipB, keepOut);
  if (after && after.loss > 0) edges.push({ ...after, role: 'after' });

  return { total: edges.reduce((sum, e) => sum + e.loss, 0), edges };
}

/**
 * Terrain loss by the Bullington method of ITU-R P.526: the whole profile is
 * replaced by one equivalent ridge, standing where the horizon rays from the
 * two antennas cross. The recommendation then adds an allowance, because real
 * hills are broad and rough and cost more than a perfect knife edge would:
 *
 *     loss = knifeEdge + (1 - exp(-knifeEdge / 6)) * (10 + 0.02 * distance in km)
 *
 * `terrain` must already include the Earth's bulge (as analysePath returns it).
 *
 * @param {{ distances: ArrayLike<number>, terrain: ArrayLike<number>, tipA: number, tipB: number, freqMHz: number }} options
 */
export function bullingtonLoss({ distances, terrain, tipA, tipB, freqMHz }) {
  const last = distances.length - 1;
  const total = distances[last];
  const none = { knifeEdge: 0, allowance: 0, total: 0, distance: null };
  if (!(total > 0) || last < 2) return none;

  // Steepest ray from A that still touches the ground somewhere.
  let slopeA = -Infinity;
  for (let i = 1; i < last; i++) {
    if (Number.isNaN(terrain[i])) continue;
    slopeA = Math.max(slopeA, (terrain[i] - tipA) / distances[i]);
  }
  if (slopeA === -Infinity) return none;
  const slopeDirect = (tipB - tipA) / total;

  let v;
  let where;
  if (slopeA <= slopeDirect) {
    // B is visible from A (or just grazing the line of sight): take the point that intrudes most.
    v = -Infinity;
    for (let i = 1; i < last; i++) {
      if (Number.isNaN(terrain[i])) continue;
      const d1 = distances[i];
      const line = tipA + slopeDirect * d1;
      const vi = diffractionParameter(freqMHz, terrain[i] - line, d1, total - d1);
      if (vi > v) {
        v = vi;
        where = d1;
      }
    }
  } else {
    // B is hidden: find the ray from B the same way, and the point where the two rays cross.
    let slopeB = -Infinity;
    for (let i = 1; i < last; i++) {
      if (Number.isNaN(terrain[i])) continue;
      slopeB = Math.max(slopeB, (terrain[i] - tipB) / (total - distances[i]));
    }
    const denom = slopeA + slopeB;
    if (!(denom > 0)) return none;
    where = (tipB - tipA + slopeB * total) / denom;
    const height = tipA + slopeA * where;
    const line = tipA + slopeDirect * where;
    v = diffractionParameter(freqMHz, height - line, where, total - where);
  }

  const knifeEdge = knifeEdgeLoss(v);
  if (knifeEdge <= 0) return none;
  const allowance = (1 - Math.exp(-knifeEdge / 6)) * (10 + 0.02 * (total / 1000));
  return { knifeEdge, allowance, total: knifeEdge + allowance, distance: where };
}

/**
 * Smooth-Earth surface heights (hstd, hsrd in metres AMSL) and effective antenna
 * heights (hte, hre in metres above the smooth surface) per ITU-R P.1812-6 Eqs. (85)-(91).
 */
export function smoothEarthHeights(distances, ground, heightA, heightB) {
  const n = distances.length;
  const last = n - 1;
  const dtot = distances[last] / 1000; // km
  const g0 = Number.isFinite(ground[0]) ? ground[0] : 0;
  const gn = Number.isFinite(ground[last]) ? ground[last] : 0;
  if (n < 3 || !(dtot > 0)) {
    return { hstd: g0, hsrd: gn, hte: Math.max(1, heightA), hre: Math.max(1, heightB) };
  }
  const hts = g0 + heightA;
  const hrs = gn + heightB;

  let v1 = 0;
  let v2 = 0;
  let prevD = distances[0] / 1000;
  let prevH = g0;
  for (let i = 1; i < n; i++) {
    const h1 = ground[i];
    if (!Number.isFinite(h1)) continue;
    const d1 = distances[i] / 1000;
    const dd = d1 - prevD;
    v1 += dd * (h1 + prevH);
    v2 += dd * (h1 * (2 * d1 + prevD) + prevH * (d1 + 2 * prevD));
    prevD = d1;
    prevH = h1;
  }
  const hst = (2 * v1 * dtot - v2) / (dtot * dtot);
  const hsr = (v2 - v1 * dtot) / (dtot * dtot);

  let hobs = -Infinity;
  let alphaObt = -Infinity;
  let alphaObr = -Infinity;
  for (let i = 1; i < last; i++) {
    const h = ground[i];
    if (!Number.isFinite(h)) continue;
    const dKm = distances[i] / 1000;
    const rem = dtot - dKm;
    if (!(dKm > 0) || !(rem > 0)) continue;
    const hh = h - (hts * rem + hrs * dKm) / dtot;
    if (hh > hobs) hobs = hh;
    const at = hh / dKm;
    const ar = hh / rem;
    if (at > alphaObt) alphaObt = at;
    if (ar > alphaObr) alphaObr = ar;
  }

  let hstp = hst;
  let hsrp = hsr;
  if (hobs > 0 && alphaObt + alphaObr > 0) {
    const gt = alphaObt / (alphaObt + alphaObr);
    const gr = alphaObr / (alphaObt + alphaObr);
    hstp = hst - hobs * gt;
    hsrp = hsr - hobs * gr;
  }

  const hstd = hstp >= g0 ? g0 : hstp;
  const hsrd = hsrp > gn ? gn : hsrp;
  return {
    hstd,
    hsrd,
    hte: Math.max(1, hts - hstd),
    hre: Math.max(1, hrs - hsrd),
  };
}

/** First-term spherical-Earth diffraction loss (dB) per ITU-R P.1812-6 Eqs. (29)-(36), vertical polarisation. */
function sphericalEarthFirstTermInner(epsr, sigma, dKm, hte, hre, adftKm, fGHz) {
  const sTerm = (18 * sigma) / fGHz;
  const K0 = 0.036 * Math.pow(adftKm * fGHz, -1 / 3) * Math.pow((epsr - 1) ** 2 + sTerm * sTerm, -0.25);
  const K = K0 * Math.sqrt(epsr * epsr + sTerm * sTerm);
  const K2 = K * K;
  const beta = (1 + 1.6 * K2 + 0.67 * K2 * K2) / (1 + 4.5 * K2 + 1.53 * K2 * K2);
  const X = 21.88 * beta * Math.pow(fGHz / (adftKm * adftKm), 1 / 3) * dKm;
  const yScale = 0.9575 * beta * Math.pow((fGHz * fGHz) / adftKm, 1 / 3);
  const Yt = yScale * hte;
  const Yr = yScale * hre;
  const Fx = X >= 1.6 ? 11 + 10 * Math.log10(X) - 17.6 * X : -20 * Math.log10(X) - 5.6488 * Math.pow(X, 1.425);
  const floor = 2 + 20 * Math.log10(K);
  const gy = (Y) => {
    const B = beta * Y;
    const raw = B > 2 ? 17.6 * Math.sqrt(B - 1.1) - 5 * Math.log10(B - 1.1) - 8 : 20 * Math.log10(B + 0.1 * B * B * B);
    return Math.max(raw, floor);
  };
  return -(Fx + gy(Yt) + gy(Yr));
}

function sphericalEarthFirstTerm(dKm, hte, hre, adftKm, fGHz, omega) {
  const land = sphericalEarthFirstTermInner(22, 0.003, dKm, hte, hre, adftKm, fGHz);
  if (omega <= 0) return land;
  const sea = sphericalEarthFirstTermInner(80, 5.0, dKm, hte, hre, adftKm, fGHz);
  return omega >= 1 ? sea : omega * sea + (1 - omega) * land;
}

/**
 * Smooth spherical-Earth diffraction loss L_dsph (dB) per ITU-R P.1812-6 Eqs. (22)-(27).
 * @param {number} dKm path length in km
 * @param {number} hte effective transmitter height in m
 * @param {number} hre effective receiver height in m
 * @param {number} apKm effective Earth radius in km
 * @param {number} fGHz frequency in GHz
 * @param {number} [omega] fraction of path over sea [0..1]
 */
export function sphericalEarthLoss(dKm, hte, hre, apKm, fGHz, omega = 0) {
  if (!(dKm > 0) || !(apKm > 0) || apKm > 1e6 || !(fGHz > 0)) return 0;
  const h1 = Math.max(0.1, hte);
  const h2 = Math.max(0.1, hre);
  const dlos = Math.sqrt(2 * apKm) * (Math.sqrt(0.001 * h1) + Math.sqrt(0.001 * h2));
  if (dKm >= dlos) return Math.max(0, sphericalEarthFirstTerm(dKm, h1, h2, apKm, fGHz, omega));

  const m = (250 * dKm * dKm) / (apKm * (h1 + h2));
  if (!(m > 1e-7)) return 0;
  const c = (h1 - h2) / (h1 + h2);
  const arg = Math.max(-1, Math.min(1, ((3 * c) / 2) * Math.sqrt((3 * m) / (m + 1) ** 3)));
  const b = 2 * Math.sqrt((m + 1) / (3 * m)) * Math.cos(Math.PI / 3 + Math.acos(arg) / 3);
  const dse1 = (dKm / 2) * (1 + b);
  const dse2 = dKm - dse1;
  const hse = ((h1 - (500 * dse1 * dse1) / apKm) * dse2 + (h2 - (500 * dse2 * dse2) / apKm) * dse1) / dKm;
  const lam = 0.2998 / fGHz;
  const hreq = 17.456 * Math.sqrt((dse1 * dse2 * lam) / dKm);
  if (hse > hreq) return 0;

  const aem = 500 * (dKm / (Math.sqrt(h1) + Math.sqrt(h2))) ** 2;
  const ldft = Math.max(0, sphericalEarthFirstTerm(dKm, h1, h2, aem, fGHz, omega));
  return Math.max(0, (1 - hse / hreq) * ldft);
}

/**
 * Closed-form smooth-Earth Bullington loss L_bulls (dB) per ITU-R P.1812-6 Attachment 4 Eqs. (105)-(112).
 * O(1) counterpart to bullingtonLoss() on a flat zero-height profile with Earth curvature apKm.
 */
export function smoothBullingtonLoss(dKm, hte, hre, apKm, fGHz) {
  if (!(dKm > 0) || !(apKm > 0) || apKm > 1e6 || !(fGHz > 0)) return 0;
  const h1 = Math.max(0.1, hte);
  const h2 = Math.max(0.1, hre);
  const lam = 0.2998 / fGHz;
  const dlos = Math.sqrt(2 * apKm) * (Math.sqrt(0.001 * h1) + Math.sqrt(0.001 * h2));

  let lus = 0;
  if (dKm < dlos) {
    const m = (250 * dKm * dKm) / (apKm * (h1 + h2));
    if (!(m > 1e-7)) return 0;
    const c = (h1 - h2) / (h1 + h2);
    const arg = Math.max(-1, Math.min(1, ((3 * c) / 2) * Math.sqrt((3 * m) / (m + 1) ** 3)));
    const b = 2 * Math.sqrt((m + 1) / (3 * m)) * Math.cos(Math.PI / 3 + Math.acos(arg) / 3);
    const dse1 = (dKm / 2) * (1 + b);
    const dse2 = dKm - dse1;
    const hse = ((h1 - (500 * dse1 * dse1) / apKm) * dse2 + (h2 - (500 * dse2 * dse2) / apKm) * dse1) / dKm;
    const numax = -hse * Math.sqrt((0.002 * dKm) / (lam * dse1 * dse2));
    lus = knifeEdgeLoss(numax);
  } else {
    const ce = 1 / apKm;
    const stm = 500 * ce * dKm - 2 * Math.sqrt(500 * ce * h1);
    const srm = 500 * ce * dKm - 2 * Math.sqrt(500 * ce * h2);
    const ds = (h2 - h1 + srm * dKm) / (stm + srm);
    const rem = dKm - ds;
    if (ds > 0 && rem > 0) {
      const nus = (h1 + stm * ds - (h1 * rem + h2 * ds) / dKm) * Math.sqrt((0.002 * dKm) / (lam * ds * rem));
      lus = knifeEdgeLoss(nus);
    }
  }
  if (lus <= 0) return 0;
  return lus + (1 - Math.exp(-lus / 6)) * (10 + 0.02 * dKm);
}

/**
 * Complete ITU-R P.1812-6 Delta-Bullington diffraction loss:
 *   L_d = L_bullington_actual + max(L_spherical_earth - L_bullington_smooth, 0)
 *
 * Preserves isolated mountain-ridge diffraction while adding linear smooth spherical-Earth
 * diffraction beyond the radio horizon over open sea and broad highland terrain.
 */
export function deltaBullingtonLoss({ distances, ground, terrain, heightA, heightB, freqMHz, k = STANDARD_K, bullington }) {
  const n = distances.length;
  const last = n - 1;
  const g0 = Number.isFinite(ground[0]) ? ground[0] : 0;
  const gn = Number.isFinite(ground[last]) ? ground[last] : 0;
  const bull =
    bullington ??
    bullingtonLoss({ distances, terrain, tipA: g0 + heightA, tipB: gn + heightB, freqMHz });

  const dKm = distances[last] / 1000;
  const apKm = (k * MEAN_EARTH_RADIUS) / 1000;
  const fGHz = freqMHz / 1000;
  if (!(dKm > 0) || !(apKm > 0) || apKm > 1e6 || n < 3) {
    return { bullington: bull, sphericalEarth: 0, smoothBullington: 0, delta: 0, total: bull.total, hte: Math.max(1, heightA), hre: Math.max(1, heightB), omega: 0 };
  }

  let seaCount = 0;
  let validCount = 0;
  for (let i = 1; i < last; i++) {
    if (!Number.isFinite(ground[i])) continue;
    validCount += 1;
    if (ground[i] <= 0.5) seaCount += 1;
  }
  const omega = validCount > 0 ? seaCount / validCount : 0;
  const { hte, hre } = smoothEarthHeights(distances, ground, heightA, heightB);
  const sphericalEarth = sphericalEarthLoss(dKm, hte, hre, apKm, fGHz, omega);
  const smoothBullington = smoothBullingtonLoss(dKm, hte, hre, apKm, fGHz);
  const delta = Math.max(0, sphericalEarth - smoothBullington);
  return {
    bullington: bull,
    sphericalEarth,
    smoothBullington,
    delta,
    total: bull.total + delta,
    hte,
    hre,
    omega,
  };
}

export const VERDICTS = [
  { min: 20, word: 'Solid', key: 'solid' },
  { min: 10, word: 'Good', key: 'good' },
  { min: 0, word: 'Marginal', key: 'marginal' },
  { min: -Infinity, word: 'Unlikely', key: 'unlikely' },
];

/** The plain word for a link margin in dB. */
export function verdictFor(marginDb) {
  return VERDICTS.find((v) => marginDb >= v.min);
}

/**
 * The whole link estimate for one hop.
 *
 * radio = {
 *   freqMHz, gainA, gainB (dBi), cableA, cableB (dB),
 *   heightA, heightB (antenna height above ground, m), k,
 *   powerA, powerB (W) and sensA, sensB (dBm) for the two ends,
 *   or just powerW and sensitivity when both ends are the same
 * }
 */
export function linkEstimate({ distances, ground, radio }) {
  const path = analysePath({
    distances,
    ground,
    heightA: radio.heightA,
    heightB: radio.heightB,
    freqMHz: radio.freqMHz,
    k: radio.k ?? STANDARD_K,
  });
  const diffraction = diffractionLoss({
    distances,
    terrain: path.terrain,
    tipA: path.tipA,
    tipB: path.tipB,
    freqMHz: radio.freqMHz,
  });
  const bullington = bullingtonLoss({
    distances,
    terrain: path.terrain,
    tipA: path.tipA,
    tipB: path.tipB,
    freqMHz: radio.freqMHz,
  });
  const deltaBullington = deltaBullingtonLoss({
    distances,
    ground,
    terrain: path.terrain,
    heightA: radio.heightA,
    heightB: radio.heightB,
    freqMHz: radio.freqMHz,
    k: radio.k ?? STANDARD_K,
    bullington,
  });
  // Two ways of charging for terrain: separate sharp ridges (Deygout up to 3 edges)
  // and ITU-R P.1812-6 Delta-Bullington (Bullington + broad-terrain allowance +
  // smooth spherical-Earth diffraction beyond the horizon). The larger wins.
  const terrainLoss = Math.max(diffraction.total, deltaBullington.total);
  const fsl = freeSpaceLoss(radio.freqMHz, path.total);

  // Everything between the two radios' sockets: the same in both directions.
  const pathLoss = fsl + terrainLoss - radio.gainA - radio.gainB + radio.cableA + radio.cableB;
  // A two-way contact needs both directions to work, and the two ends may have
  // different transmit power and different receivers. Work out each direction
  // and judge the link by the weaker one.
  const powerA = radio.powerA ?? radio.powerW;
  const powerB = radio.powerB ?? radio.powerW;
  const sensA = radio.sensA ?? radio.sensitivity;
  const sensB = radio.sensB ?? radio.sensitivity;
  const direction = (powerW, sensitivity) => {
    if (!(powerW > 0)) return { received: -Infinity, margin: -Infinity };
    const received = wattsToDbm(powerW) - pathLoss;
    return { received, margin: received - sensitivity };
  };
  const aToB = direction(powerA, sensB);
  const bToA = direction(powerB, sensA);
  // An end with no transmitter (a broadcast receiver) makes the link one-way:
  // only the direction that exists is judged.
  const oneWay = powerA > 0 && !(powerB > 0) ? 'aToB' : powerB > 0 && !(powerA > 0) ? 'bToA' : null;
  const weaker = oneWay ?? (bToA.margin < aToB.margin ? 'bToA' : 'aToB');
  const { received, margin } = weaker === 'bToA' ? bToA : aToB;
  return {
    path,
    diffraction,
    bullington,
    deltaBullington,
    terrainLoss,
    terrainMethod: terrainLoss === 0 ? 'none' : deltaBullington.total > diffraction.total ? 'allowance' : 'edges',
    freeSpaceLoss: fsl,
    aToB,
    bToA,
    weaker,
    oneWay,
    twoWayDiffers: !oneWay && Math.abs(aToB.margin - bToA.margin) > 0.05,
    received,
    margin,
    verdict: verdictFor(margin),
  };
}

/**
 * Where along the path the 2 m data is worth fetching, as a list of
 * [from, to] stretches in metres:
 *   - the first and last `endLength` metres (the Fresnel zone is narrow there,
 *     so small features decide whether the antenna clears them),
 *   - anywhere the terrain is within one Fresnel radius of the line of sight,
 *     above or below it (a near miss either way),
 *   - around each diffraction edge.
 * Stretches buried deep under the line of sight are left alone: finer data
 * there would not change the answer. So are stretches where the Fresnel zone
 * is wide (long paths on low frequencies): a few metres of extra precision
 * means nothing against a zone hundreds of metres across.
 */
export function detailStretches({ distances, path, diffraction, endLength = 2000, pad = 200, fresnelLimit = DETAIL_FRESNEL_LIMIT }) {
  const total = path.total;
  const raw = [];
  const ends = Math.min(endLength, total / 2);
  raw.push([0, ends], [total - ends, total]);

  let start = null;
  for (let i = 0; i < distances.length; i++) {
    const r = path.fresnel[i];
    const near = r > 0 && r <= fresnelLimit && Math.abs(path.clearance[i]) < r;
    if (near && start === null) start = distances[i];
    if (!near && start !== null) {
      raw.push([start - pad, distances[i - 1] + pad]);
      start = null;
    }
  }
  if (start !== null) raw.push([start - pad, total]);

  for (const edge of diffraction.edges) {
    if (path.fresnel[edge.index] <= fresnelLimit) raw.push([edge.distance - 1.5 * pad, edge.distance + 1.5 * pad]);
  }

  return mergeStretches(raw.map(([a, b]) => [Math.max(0, a), Math.min(total, b)]));
}

/** Sort stretches and join the ones that touch or overlap. */
export function mergeStretches(stretches) {
  const sorted = stretches.filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
  const merged = [];
  for (const [a, b] of sorted) {
    const lastOne = merged[merged.length - 1];
    if (lastOne && a <= lastOne[1]) lastOne[1] = Math.max(lastOne[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

/** The parts of `wanted` that are not already covered by `have`. */
export function subtractStretches(wanted, have) {
  const result = [];
  for (const [a, b] of mergeStretches(wanted)) {
    let cursor = a;
    for (const [ha, hb] of mergeStretches(have)) {
      if (hb <= cursor || ha >= b) continue;
      if (ha > cursor) result.push([cursor, ha]);
      cursor = Math.max(cursor, hb);
    }
    if (cursor < b) result.push([cursor, b]);
  }
  // Slivers shorter than a few metres are not worth a download.
  return result.filter(([a, b]) => b - a > 4);
}
