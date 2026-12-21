// Pure maths for single-point radio coverage heatmaps.
//
// Sweeps radial rays outward from point A using the parabolic Earth-drop frame
// (h'(x) = h(x) - x^2 / (2 k R)), where straight lines have the exact same
// vertical clearance as adding Earth bulge d1*d2/(2 k R) to terrain. Maintaining
// the upper convex hull along each ray gives Sightline's Bullington + ITU
// allowance diffraction loss at every radial distance in a single O(N) pass.
//
// Nothing in here touches the DOM or network, so every formula is unit-tested
// directly against js/radio.js.

import { MEAN_EARTH_RADIUS } from './geo.js';
import {
  STANDARD_K,
  diffractionParameter,
  freeSpaceLoss,
  knifeEdgeLoss,
  smoothBullingtonLoss,
  sphericalEarthLoss,
  wavelength,
  wattsToDbm,
} from './radio.js';

const DEG = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export const MIN_COVERAGE_RADIUS = 5000;
export const MAX_COVERAGE_RADIUS = 350000;
export const DEFAULT_RAYS = 720; // 0.5 degree azimuth spacing

/**
 * Total link budget in dB (maximum allowable free-space + terrain loss for 0 dB margin).
 * Uses the weaker direction when two-way, or the active direction when one end is receive-only,
 * matching linkEstimate() in js/radio.js.
 *
 * @param {any} radio resolved radio figures from resolveRadio()
 * @returns {{ budget: number, oneWay: 'aToB' | 'bToA' | null }}
 */
export function linkBudget(radio) {
  const powerA = radio.powerA ?? radio.powerW ?? 0;
  const powerB = radio.powerB ?? radio.powerW ?? 0;
  const sensA = radio.sensA ?? radio.sensitivity;
  const sensB = radio.sensB ?? radio.sensitivity;
  const netGain = radio.gainA + radio.gainB - radio.cableA - radio.cableB;

  const hasA = powerA > 0;
  const hasB = powerB > 0;
  if (!hasA && !hasB) return { budget: -Infinity, oneWay: null };
  const budgetAB = hasA ? wattsToDbm(powerA) + netGain - sensB : -Infinity;
  const budgetBA = hasB ? wattsToDbm(powerB) + netGain - sensA : -Infinity;
  if (hasA && !hasB) return { budget: budgetAB, oneWay: 'aToB' };
  if (hasB && !hasA) return { budget: budgetBA, oneWay: 'bToA' };
  return { budget: Math.min(budgetAB, budgetBA), oneWay: null };
}

/**
 * Automatic coverage radius in metres: the distance where free-space loss alone
 * exhausts the link budget, clamped to [minMetres, maxMetres].
 *
 * @param {any} radio
 * @param {{ minMetres?: number, maxMetres?: number }} [limits]
 */
export function autoRadius(radio, { minMetres = MIN_COVERAGE_RADIUS, maxMetres = MAX_COVERAGE_RADIUS } = {}) {
  const { budget } = linkBudget(radio);
  if (!Number.isFinite(budget)) return minMetres;
  const fslAt1km = 32.45 + 20 * Math.log10(radio.freqMHz);
  const exponent = (budget - fslAt1km) / 20;
  if (exponent > 6) return maxMetres;
  const metres = 1000 * 10 ** exponent;
  if (!Number.isFinite(metres) || metres <= minMetres) return minMetres;
  return Math.min(maxMetres, Math.ceil(metres / 1000) * 1000);
}

/**
 * Radial sample distances (metres from A) out to `radiusMetres`.
 * Finer near A where the Fresnel zone and terrain layers are fine; coarser further out.
 *
 * @param {number} radiusMetres
 * @returns {Float32Array}
 */
export function buildDistances(radiusMetres) {
  const ds = [];
  const zones = [
    [25, 500, 25],
    [550, 5000, 50],
    [5100, 20000, 125],
    [20250, 45000, 250],
    [45500, 100000, 500],
    [101000, MAX_COVERAGE_RADIUS, 1000],
  ];
  for (const [start, end, step] of zones) {
    const limit = Math.min(end, radiusMetres);
    for (let d = start; d <= limit; d += step) ds.push(d);
    if (radiusMetres <= end) break;
  }
  if (ds.length === 0 || ds[ds.length - 1] < radiusMetres) ds.push(radiusMetres);
  return Float32Array.from(ds);
}

/**
 * Farthest distance (metres) across all rays where margin (budget - pathLoss) >= 0 dB.
 * Returns 0 when no sample clears the link budget.
 *
 * @param {{ distances: Float32Array, pathLoss: Float32Array, numRays: number, budget: number }} options
 * @returns {number}
 */
export function reachedRadius({ distances, pathLoss, numRays, budget }) {
  if (!Number.isFinite(budget) || numRays <= 0 || distances.length === 0) return 0;
  const nSteps = distances.length;
  let maxIdx = -1;
  for (let r = 0; r < numRays; r++) {
    const base = r * nSteps;
    // Walk inward from the farthest step down to current best index.
    for (let i = nSteps - 1; i > maxIdx; i--) {
      if (budget - pathLoss[base + i] >= 0) {
        maxIdx = i;
        break;
      }
    }
    if (maxIdx === nSteps - 1) break;
  }
  return maxIdx >= 0 ? distances[maxIdx] : 0;
}

/**
 * Concentric distance rings used to fetch terrain tiles progressively so rays blocked
 * by an inner mountain skip tile downloads for all outer rings behind it.
 *
 * @param {number} radiusMetres
 * @returns {{ from: number, to: number }[]}
 */
export function coverageRings(radiusMetres) {
  const edges = [0, 5000, 20000, 45000, MAX_COVERAGE_RADIUS];
  const rings = [];
  for (let i = 0; i < edges.length - 1; i++) {
    if (edges[i] >= radiusMetres) break;
    rings.push({ from: edges[i], to: Math.min(edges[i + 1], radiusMetres) });
  }
  return rings;
}

/**
 * Create incremental state for marching outward along a single ray from A.
 *
 * @param {{ groundA: number, heightA: number, heightB: number, freqMHz: number, k?: number }} options
 */
export function createRayState({ groundA, heightA, heightB, freqMHz, k = STANDARD_K }) {
  return {
    groundA,
    tipA: groundA + heightA,
    heightB,
    freqMHz,
    fGHz: freqMHz / 1000,
    apKm: (k * MEAN_EARTH_RADIUS) / 1000,
    inv2kR: 1 / (2 * k * MEAN_EARTH_RADIUS),
    lambda: wavelength(freqMHz),
    maxSlopeA: -Infinity,
    obsDist: 0,
    // Upper convex hull of curved-Earth (x, g') seen so far along this ray.
    hx: /** @type {number[]} */ ([]),
    hy: /** @type {number[]} */ ([]),
    // Incremental ITU-R P.1812-6 smooth-Earth state:
    //   v1, v2: running trapezoidal integrals (Eqs. 85-86) in km / m
    //   fhx, fhy: upper convex hull of flat (dKm, ground) for O(|hull|) hobs & alphaObr
    //   maxFlatSlopeA: running max of (ground - tipA) / dKm for O(1) alphaObt
    prevDKm: 0,
    prevH: groundA,
    v1: 0,
    v2: 0,
    seaCount: 0,
    interiorCount: 0,
    maxFlatSlopeA: -Infinity,
    fhx: /** @type {number[]} */ ([]),
    fhy: /** @type {number[]} */ ([]),
  };
}

/**
 * Advance a ray state over a slice of samples [startIndex .. endIndex) and write total
 * path loss (free-space loss + ITU-R P.1812-6 Delta-Bullington diffraction, in dB) into `out`.
 *
 * @param {ReturnType<typeof createRayState>} state
 * @param {ArrayLike<number>} distances metres from A
 * @param {ArrayLike<number>} ground metres above sea level for samples [startIndex .. endIndex)
 * @param {Float32Array} out total path loss per sample (same indexing as `distances`)
 * @param {number} startIndex
 * @param {number} endIndex
 */
export function advanceRay(state, distances, ground, out, startIndex, endIndex) {
  const { groundA, tipA, heightB, freqMHz, fGHz, apKm, inv2kR, hx, hy, fhx, fhy } = state;
  const checkSpherical = apKm > 0 && apKm <= 1e6;
  for (let i = startIndex; i < endIndex; i++) {
    const x = distances[i];
    const g = ground[i - startIndex];
    if (!Number.isFinite(g) || !(x > 0)) {
      out[i] = Infinity;
      continue;
    }
    const dKm = x / 1000;
    const drop = x * x * inv2kR;
    const gPrime = g - drop;
    const tipBPrime = gPrime + heightB;
    const slopeDirect = (tipBPrime - tipA) / x;

    // 1. Bullington + ITU broad-terrain allowance on actual curved-Earth hull.
    let bullTotal = 0;
    const hullLen = hx.length;
    if (hullLen > 0) {
      let v = -Infinity;
      if (state.maxSlopeA <= slopeDirect) {
        for (let h = 0; h < hullLen; h++) {
          const d1 = hx[h];
          const line = tipA + slopeDirect * d1;
          const vi = diffractionParameter(freqMHz, hy[h] - line, d1, x - d1);
          if (vi > v) v = vi;
        }
      } else {
        let slopeB = -Infinity;
        for (let h = 0; h < hullLen; h++) {
          const s = (hy[h] - tipBPrime) / (x - hx[h]);
          if (s > slopeB) slopeB = s;
        }
        const denom = state.maxSlopeA + slopeB;
        if (denom > 0) {
          const where = (tipBPrime - tipA + slopeB * x) / denom;
          if (where > 0 && where < x) {
            const hDiff = (state.maxSlopeA - slopeDirect) * where;
            v = diffractionParameter(freqMHz, hDiff, where, x - where);
          }
        }
      }
      const ke = knifeEdgeLoss(v);
      if (ke > 0) {
        const allowance = (1 - Math.exp(-ke / 6)) * (10 + 0.02 * dKm);
        bullTotal = ke + allowance;
      }
    }

    // 2. Incremental ITU-R P.1812-6 spherical-Earth Delta-Bullington correction:
    //    delta = max(0, L_dsph - L_bulls) using running v1/v2 integrals and the flat-ground upper hull.
    const dd = dKm - state.prevDKm;
    const v1Here = state.v1 + dd * (g + state.prevH);
    const v2Here = state.v2 + dd * (g * (2 * dKm + state.prevDKm) + state.prevH * (dKm + 2 * state.prevDKm));

    let deltaSph = 0;
    if (checkSpherical && state.interiorCount > 0) {
      const hst = (2 * v1Here * dKm - v2Here) / (dKm * dKm);
      const hsr = (v2Here - v1Here * dKm) / (dKm * dKm);
      const hrs = g + heightB;
      const chordSlope = (hrs - tipA) / dKm;

      let hobs = -Infinity;
      let alphaObr = -Infinity;
      const fhLen = fhx.length;
      for (let h = 0; h < fhLen; h++) {
        const dk = fhx[h];
        const rem = dKm - dk;
        if (!(rem > 0)) continue;
        const hh = fhy[h] - (tipA + chordSlope * dk);
        if (hh > hobs) hobs = hh;
        const ar = hh / rem;
        if (ar > alphaObr) alphaObr = ar;
      }
      const alphaObt = state.maxFlatSlopeA - chordSlope;

      let hstp = hst;
      let hsrp = hsr;
      if (hobs > 0 && alphaObt + alphaObr > 0) {
        const gt = alphaObt / (alphaObt + alphaObr);
        const gr = alphaObr / (alphaObt + alphaObr);
        hstp = hst - hobs * gt;
        hsrp = hsr - hobs * gr;
      }
      const hstd = hstp >= groundA ? groundA : hstp;
      const hsrd = hsrp > g ? g : hsrp;
      const hte = Math.max(1, tipA - hstd);
      const hre = Math.max(1, hrs - hsrd);
      const omega = state.seaCount / state.interiorCount;
      const ldsph = sphericalEarthLoss(dKm, hte, hre, apKm, fGHz, omega);
      if (ldsph > 0) {
        const lbulls = smoothBullingtonLoss(dKm, hte, hre, apKm, fGHz);
        if (ldsph > lbulls) deltaSph = ldsph - lbulls;
      }
    }

    out[i] = freeSpaceLoss(freqMHz, x) + bullTotal + deltaSph;

    // Commit running smooth-Earth integrals & sea count for subsequent steps (this sample is now interior).
    state.v1 = v1Here;
    state.v2 = v2Here;
    state.prevDKm = dKm;
    state.prevH = g;
    state.interiorCount += 1;
    if (g <= 0.5) state.seaCount += 1;

    // Update steepest flat-ground slope from tipA and flat-ground upper convex hull.
    const flatSlope = (g - tipA) / dKm;
    if (flatSlope > state.maxFlatSlopeA) state.maxFlatSlopeA = flatSlope;
    while (fhx.length >= 2) {
      const m = fhx.length;
      const cross = (fhx[m - 1] - fhx[m - 2]) * (g - fhy[m - 2]) - (fhy[m - 1] - fhy[m - 2]) * (dKm - fhx[m - 2]);
      if (cross >= 0) {
        fhx.pop();
        fhy.pop();
      } else {
        break;
      }
    }
    fhx.push(dKm);
    fhy.push(g);

    // Update steepest curved-Earth horizon ray from A and curved upper convex hull.
    const slopeHere = (gPrime - tipA) / x;
    if (slopeHere > state.maxSlopeA) {
      state.maxSlopeA = slopeHere;
      state.obsDist = x;
    }
    while (hx.length >= 2) {
      const n = hx.length;
      const cross = (hx[n - 1] - hx[n - 2]) * (gPrime - hy[n - 2]) - (hy[n - 1] - hy[n - 2]) * (x - hx[n - 2]);
      if (cross >= 0) {
        hx.pop();
        hy.pop();
      } else {
        break;
      }
    }
    hx.push(x);
    hy.push(gPrime);
  }
}

/**
 * Convenience wrapper: run a full single ray from start to end.
 *
 * @param {{ distances: ArrayLike<number>, ground: ArrayLike<number>, groundA: number,
 *   heightA: number, heightB: number, freqMHz: number, k?: number }} options
 */
export function sweepRay({ distances, ground, groundA, heightA, heightB, freqMHz, k = STANDARD_K }) {
  const out = new Float32Array(distances.length);
  const state = createRayState({ groundA, heightA, heightB, freqMHz, k });
  advanceRay(state, distances, ground, out, 0, distances.length);
  return { pathLoss: out, state };
}

/**
 * Provably conservative early-stop lookahead along the rest of a ray using the 1 km
 * `medium` max-height layer.
 *
 * Returns the farthest distance (metres) along [rStart .. rMax] where any point could
 * possibly achieve path loss <= maxPathLoss, or 0 if the ray is permanently dead beyond
 * `rStart`. Uses the d2 -> infinity diffraction floor so shadow recovery behind a ridge
 * is never missed, and tests every 1 km cell individually so taller peaks behind a hill
 * or lowlands visible from a mountain top are never missed.
 *
 * @param {ReturnType<typeof createRayState>} state
 * @param {{ mediumDistances: ArrayLike<number>, mediumHeights: ArrayLike<number>, maxPathLoss: number, cushionMetres?: number }} options
 * @returns {number}
 */
export function farthestReachable(state, { mediumDistances, mediumHeights, maxPathLoss, cushionMetres = 25 }) {
  if (!Number.isFinite(maxPathLoss)) return 0;
  const { tipA, heightB, freqMHz, inv2kR, lambda, maxSlopeA, obsDist } = state;
  const hasObstacle = obsDist > 0 && Number.isFinite(maxSlopeA);
  const invSqrtFactor = hasObstacle ? Math.sqrt(2 / (lambda * obsDist)) : 0;

  let farthest = 0;
  for (let i = 0; i < mediumDistances.length; i++) {
    const r = mediumDistances[i];
    const hMax = mediumHeights[i];
    if (!Number.isFinite(hMax) || !(r > 0)) continue;

    // Optimistic distance for FSL: near edge of this 1 km cell.
    const rNear = Math.max(100, r - 500);
    const fsl = freeSpaceLoss(freqMHz, rNear);
    if (fsl > maxPathLoss) continue;

    if (!hasObstacle) {
      farthest = r + 500;
      continue;
    }

    // Optimistic target tip in parabolic frame (highest ground in the 1 km cell + cushion).
    const tipBMaxPrime = hMax + cushionMetres + heightB - r * r * inv2kR;
    const slopeDir = (tipBMaxPrime - tipA) / r;
    if (slopeDir >= maxSlopeA) {
      // Potentially line of sight above the confirmed obstacle.
      farthest = r + 500;
      continue;
    }

    // Guaranteed blocked: lower bound on obstacle intrusion and diffraction (d2 -> infinity).
    const hMin = obsDist * (maxSlopeA - slopeDir);
    const vMin = hMin * invSqrtFactor;
    const ke = knifeEdgeLoss(vMin);
    const allowance = ke > 0 ? (1 - Math.exp(-ke / 6)) * (10 + 0.02 * (rNear / 1000)) : 0;
    if (fsl + ke + allowance <= maxPathLoss) {
      farthest = r + 500;
    }
  }
  return farthest;
}

/**
 * Spherical destination point a given distance and true bearing from (lat, lon).
 * @param {number} lat
 * @param {number} lon
 * @param {number} bearingDeg
 * @param {number} metres
 */
export function destination(lat, lon, bearingDeg, metres) {
  const d = metres / MEAN_EARTH_RADIUS;
  const b = bearingDeg * DEG;
  const p1 = lat * DEG;
  const l1 = lon * DEG;
  const sinP1 = Math.sin(p1);
  const cosP1 = Math.cos(p1);
  const sinD = Math.sin(d);
  const cosD = Math.cos(d);
  const p2 = Math.asin(Math.max(-1, Math.min(1, sinP1 * cosD + cosP1 * sinD * Math.cos(b))));
  const l2 = l1 + Math.atan2(Math.sin(b) * sinD * cosP1, cosD - sinP1 * Math.sin(p2));
  return { lat: p2 * RAD_TO_DEG, lon: l2 * RAD_TO_DEG };
}

/**
 * Geographic bounding box around (lat, lon) covering `radiusMetres` in all directions.
 * @param {number} lat
 * @param {number} lon
 * @param {number} radiusMetres
 */
export function coverageBounds(lat, lon, radiusMetres) {
  const pad = radiusMetres * 1.01;
  const north = destination(lat, lon, 0, pad).lat;
  const south = destination(lat, lon, 180, pad).lat;
  const east = destination(lat, lon, 90, pad).lon;
  const west = destination(lat, lon, 270, pad).lon;
  // At high latitudes, the northern corners span slightly more degrees of longitude than due east/west.
  const cosNorth = Math.cos(north * DEG);
  const cosMid = Math.cos(lat * DEG);
  const halfLon = ((east - west) / 2) * (cosNorth > 0.05 ? cosMid / cosNorth : 1);
  return { south, north, west: lon - halfLon, east: lon + halfLon };
}

/** Default RGBA palette for Solid (>=20 dB), Good (10..20 dB) and Marginal (0..10 dB). */
export const COVERAGE_PALETTE = {
  light: {
    solid: [22, 134, 84, 175],
    good: [72, 182, 118, 128],
    marginal: [222, 148, 14, 118],
  },
  dark: {
    solid: [54, 196, 132, 165],
    good: [76, 172, 134, 118],
    marginal: [232, 166, 38, 114],
  },
};

const mercY = (latDeg) => Math.log(Math.tan(Math.PI / 4 + (latDeg * DEG) / 2));

/**
 * Rasterize a polar pathLoss grid onto a Web Mercator RGBA buffer matching Leaflet's
 * EPSG:3857 projection, so L.imageOverlay aligns cleanly with the map.
 *
 * @param {{
 *   lat: number, lon: number, radiusMetres: number,
 *   numRays: number, distances: Float32Array, pathLoss: Float32Array,
 *   budget: number, size?: number, palette?: typeof COVERAGE_PALETTE.light
 * }} options
 * @returns {{ rgba: Uint8ClampedArray, width: number, height: number, bounds: { south: number, north: number, west: number, east: number } }}
 */
export function rasterizeCoverage({
  lat,
  lon,
  radiusMetres,
  numRays,
  distances,
  pathLoss,
  budget,
  size = 512,
  palette = COVERAGE_PALETTE.light,
}) {
  const bounds = coverageBounds(lat, lon, radiusMetres);
  const rgba = new Uint8ClampedArray(size * size * 4);
  if (!Number.isFinite(budget) || numRays <= 0 || distances.length === 0) {
    return { rgba, width: size, height: size, bounds };
  }

  const mNorth = mercY(bounds.north);
  const mSouth = mercY(bounds.south);
  const mSpan = mNorth - mSouth;
  const lonSpan = bounds.east - bounds.west;

  const p1 = lat * DEG;
  const sinP1 = Math.sin(p1);
  const cosP1 = Math.cos(p1);

  // Precompute per-row and per-column trig tables to keep inner loop fast.
  const sinLat = new Float64Array(size);
  const cosLat = new Float64Array(size);
  for (let py = 0; py < size; py++) {
    const my = mNorth - ((py + 0.5) / size) * mSpan;
    const phi = 2 * Math.atan(Math.exp(my)) - Math.PI / 2;
    sinLat[py] = Math.sin(phi);
    cosLat[py] = Math.cos(phi);
  }
  const sinDL = new Float64Array(size);
  const cosDL = new Float64Array(size);
  for (let px = 0; px < size; px++) {
    const dLon = (bounds.west + ((px + 0.5) / size) * lonSpan - lon) * DEG;
    sinDL[px] = Math.sin(dLon);
    cosDL[px] = Math.cos(dLon);
  }

  const nSteps = distances.length;
  const maxD = distances[nSteps - 1];
  // Build a small lookup table from distance -> step index for O(1) radial lookup.
  const LUT_STEP = radiusMetres > 120000 ? 100 : 25;
  const lutLimit = Math.min(maxD, radiusMetres);
  const lutLen = Math.ceil(lutLimit / LUT_STEP) + 2;
  const lutIdx = new Uint16Array(lutLen);
  let cur = 0;
  for (let k = 0; k < lutLen; k++) {
    const d = k * LUT_STEP;
    while (cur < nSteps - 1 && distances[cur + 1] <= d) cur += 1;
    lutIdx[k] = cur;
  }

  const invTwoPi = numRays / (2 * Math.PI);
  const cSolid = palette.solid;
  const cGood = palette.good;
  const cMarginal = palette.marginal;

  for (let py = 0; py < size; py++) {
    const sP2 = sinLat[py];
    const cP2 = cosLat[py];
    const rowOff = py * size * 4;
    for (let px = 0; px < size; px++) {
      const cDL = cosDL[px];
      const cosC = Math.max(-1, Math.min(1, sinP1 * sP2 + cosP1 * cP2 * cDL));
      const r = Math.acos(cosC) * MEAN_EARTH_RADIUS;
      if (r > radiusMetres) continue;

      let loss;
      if (r <= distances[0]) {
        // Right at point A: average first ring loss.
        loss = pathLoss[0];
      } else {
        const y = sinDL[px] * cP2;
        const x = cosP1 * sP2 - sinP1 * cP2 * cDL;
        let az = Math.atan2(y, x);
        if (az < 0) az += 2 * Math.PI;
        const rf = az * invTwoPi;
        const r0 = Math.floor(rf) % numRays;
        const r1 = (r0 + 1) % numRays;
        const tr = rf - Math.floor(rf);

        const di = lutIdx[Math.min(lutLen - 1, Math.floor(r / LUT_STEP))];
        const di1 = Math.min(nSteps - 1, di + 1);
        const span = distances[di1] - distances[di];
        const td = span > 0 ? Math.max(0, Math.min(1, (r - distances[di]) / span)) : 0;

        const base0 = r0 * nSteps;
        const base1 = r1 * nSteps;
        const l00 = pathLoss[base0 + di];
        const l01 = pathLoss[base0 + di1];
        const l10 = pathLoss[base1 + di];
        const l11 = pathLoss[base1 + di1];
        // If any corner is unreachable (Infinity), fall back to nearest finite or Infinity.
        if (Number.isFinite(l00) && Number.isFinite(l01) && Number.isFinite(l10) && Number.isFinite(l11)) {
          loss = (l00 * (1 - td) + l01 * td) * (1 - tr) + (l10 * (1 - td) + l11 * td) * tr;
        } else {
          const ri = tr < 0.5 ? base0 : base1;
          loss = pathLoss[ri + (td < 0.5 ? di : di1)];
        }
      }

      const margin = budget - loss;
      if (!(margin >= 0)) continue;
      const color = margin >= 20 ? cSolid : margin >= 10 ? cGood : cMarginal;
      const o = rowOff + px * 4;
      rgba[o] = color[0];
      rgba[o + 1] = color[1];
      rgba[o + 2] = color[2];
      rgba[o + 3] = color[3];
    }
  }

  return { rgba, width: size, height: size, bounds };
}
