// Runs the radial coverage sweep in a module Web Worker so the map stays smooth.
// Also exports runCoverageSweep() so browsers without module workers can fall back
// to running the exact same code on the main thread.

import {
  DEFAULT_RAYS,
  advanceRay,
  autoRadius,
  buildDistances,
  coverageRings,
  createRayState,
  destination,
  farthestReachable,
  linkBudget,
} from './coverage-math.js';
import { openCoverageTerrain } from './coverage-terrain.js';
import { toGrid } from './projection.js';

const KNOT_METRES = 5000;
// Cushion added to link budget during ray pruning so small gain/power tweaks can
// recolor the cached sweep without refetching tiles.
const PRUNE_CUSHION_DB = 10;

const terrainCache = new Map(); // baseUrl -> Promise<terrain>
function getTerrain(baseUrl) {
  if (!terrainCache.has(baseUrl)) {
    terrainCache.set(
      baseUrl,
      openCoverageTerrain(baseUrl).catch((err) => {
        terrainCache.delete(baseUrl);
        throw err;
      }),
    );
  }
  return terrainCache.get(baseUrl);
}

/**
 * Compute polar path loss around point A, pruning blocked rays ring-by-ring using
 * the 1 km `medium` max-height layer so tiles behind steep mountains are never fetched.
 *
 * @param {{
 *   baseUrl: string, lat: number, lon: number, radio: any,
 *   numRays?: number, onProgress?: (fraction: number) => void, isCancelled?: () => boolean
 * }} options
 */
export async function runCoverageSweep({
  baseUrl,
  lat,
  lon,
  radio,
  numRays = DEFAULT_RAYS,
  onProgress,
  isCancelled = () => false,
}) {
  const terrain = await getTerrain(baseUrl);
  if (isCancelled()) return null;
  if (!terrain.covers(lat, lon)) return { outside: true };

  const radiusMetres = autoRadius(radio);
  const { budget } = linkBudget(radio);
  const prunedBudget = budget + PRUNE_CUSHION_DB;
  const distances = buildDistances(radiusMetres);
  const nSteps = distances.length;
  const rings = coverageRings(radiusMetres);

  const bytesBefore = terrain.stats.bytes;
  const reqBefore = terrain.stats.requests;

  const groundA = await terrain.heightAt(lat, lon);
  if (isCancelled()) return null;

  // Precompute grid knots every 5 km along each ray (linear interpolation between knots
  // matches horizon.js and is accurate to a few metres over 5 km).
  const numKnots = Math.ceil(radiusMetres / KNOT_METRES) + 1;
  const knotX = new Float64Array(numRays * numKnots);
  const knotY = new Float64Array(numRays * numKnots);
  const origin = toGrid(lat, lon);
  for (let r = 0; r < numRays; r++) {
    const az = (r * 360) / numRays;
    const base = r * numKnots;
    knotX[base] = origin.x;
    knotY[base] = origin.y;
    for (let k = 1; k < numKnots; k++) {
      const p = destination(lat, lon, az, k * KNOT_METRES);
      const g = toGrid(p.lat, p.lon);
      knotX[base + k] = g.x;
      knotY[base + k] = g.y;
    }
  }

  const gridAt = (rayIndex, dist) => {
    const base = rayIndex * numKnots;
    const f = dist / KNOT_METRES;
    const k = Math.min(numKnots - 2, Math.floor(f));
    const t = f - k;
    return [
      knotX[base + k] * (1 - t) + knotX[base + k + 1] * t,
      knotY[base + k] * (1 - t) + knotY[base + k + 1] * t,
    ];
  };

  // Preload 1 km `medium` heights along every ray once (single 155 KB file) for safe lookahead pruning.
  const medSteps = Math.max(1, Math.ceil(radiusMetres / 1000));
  const medDistances = Float32Array.from({ length: medSteps }, (_, i) => (i + 1) * 1000);
  const medXs = new Float64Array(numRays * medSteps);
  const medYs = new Float64Array(numRays * medSteps);
  for (let r = 0; r < numRays; r++) {
    const off = r * medSteps;
    for (let m = 0; m < medSteps; m++) {
      const [gx, gy] = gridAt(r, medDistances[m]);
      medXs[off + m] = gx;
      medYs[off + m] = gy;
    }
  }
  const medAllHeights = await terrain.sampleMedium(medXs, medYs);
  if (isCancelled()) return null;

  const pathLoss = new Float32Array(numRays * nSteps);
  pathLoss.fill(Infinity);
  const rayStates = Array.from({ length: numRays }, () =>
    createRayState({
      groundA,
      heightA: radio.heightA,
      heightB: radio.heightB,
      freqMHz: radio.freqMHz,
      k: radio.k,
    }),
  );
  // Farthest distance still worth marching on each ray (updated by medium lookahead after each ring).
  const rayLimit = new Float32Array(numRays).fill(radiusMetres);

  // Map each ring to its [startIdx, endIdx) slice inside `distances`.
  const ringSlices = rings.map(({ from, to }) => {
    let startIdx = 0;
    while (startIdx < nSteps && distances[startIdx] <= from) startIdx += 1;
    let endIdx = startIdx;
    while (endIdx < nSteps && distances[endIdx] <= to) endIdx += 1;
    return { from, to, startIdx, endIdx };
  });

  // Step index where `detail` (10 m, <= 500 m) transitions to `near` (40 m, <= 8 km).
  let detailEnd = 0;
  while (detailEnd < nSteps && distances[detailEnd] <= 500) detailEnd += 1;

  for (let ri = 0; ri < ringSlices.length; ri++) {
    const { from, to, startIdx, endIdx } = ringSlices[ri];
    if (startIdx >= endIdx) continue;

    // Active rays that can still reach past `from`, and the farthest distance any active ray needs.
    const active = [];
    let ringMaxReach = from;
    for (let r = 0; r < numRays; r++) {
      if (rayLimit[r] > from) {
        active.push(r);
        if (rayLimit[r] > ringMaxReach) ringMaxReach = rayLimit[r];
      }
    }
    if (active.length === 0) break;

    let effectiveEnd = endIdx;
    if (from >= 45000 && ringMaxReach < to) {
      effectiveEnd = startIdx;
      while (effectiveEnd < endIdx && distances[effectiveEnd] <= ringMaxReach) effectiveEnd += 1;
      if (effectiveEnd <= startIdx) break;
    }

    // Within ring 0 (0..5 km), split into close-in detail (<= 500 m) and near (500 m..5 km).
    // From 5..45 km use fine (100 m tiles); beyond 45 km use blended medium (1 km, already in RAM).
    const subBands =
      from === 0
        ? [
            { layer: 'detail', s: startIdx, e: Math.min(detailEnd, effectiveEnd) },
            { layer: 'near', s: Math.min(detailEnd, effectiveEnd), e: effectiveEnd },
          ]
        : from >= 45000
          ? [{ layer: 'medium', s: startIdx, e: effectiveEnd }]
          : [{ layer: 'fine', s: startIdx, e: effectiveEnd }];

    for (const band of subBands) {
      const count = band.e - band.s;
      if (count <= 0) continue;
      const totalPts = active.length * count;
      const xs = new Float64Array(totalPts);
      const ys = new Float64Array(totalPts);
      for (let a = 0; a < active.length; a++) {
        const r = active[a];
        const base = a * count;
        for (let j = 0; j < count; j++) {
          const [gx, gy] = gridAt(r, distances[band.s + j]);
          xs[base + j] = gx;
          ys[base + j] = gy;
        }
      }
      const heights =
        band.layer === 'detail'
          ? await terrain.sampleDetail(xs, ys)
          : band.layer === 'medium'
            ? await terrain.sampleMedium(xs, ys, { blend: true })
            : await terrain.sampleTiled(band.layer, xs, ys);
      if (isCancelled()) return null;

      for (let a = 0; a < active.length; a++) {
        const r = active[a];
        const rayOut = pathLoss.subarray(r * nSteps, (r + 1) * nSteps);
        const rayHeights = heights.subarray(a * count, (a + 1) * count);
        advanceRay(rayStates[r], distances, rayHeights, rayOut, band.s, band.e);
      }
    }

    onProgress?.((ri + 1) / ringSlices.length);

    // Prune active rays against `medium` before fetching tiles for the next outer ring.
    if (ri < ringSlices.length - 1) {
      const medStart = Math.min(medSteps, Math.floor(to / 1000));
      const restDist = medDistances.subarray(medStart);
      for (let a = 0; a < active.length; a++) {
        const r = active[a];
        const restHeights = medAllHeights.subarray(r * medSteps + medStart, (r + 1) * medSteps);
        rayLimit[r] = farthestReachable(rayStates[r], {
          mediumDistances: restDist,
          mediumHeights: restHeights,
          maxPathLoss: prunedBudget,
        });
      }
    }
  }

  return {
    outside: false,
    lat,
    lon,
    groundA,
    radiusMetres,
    numRays,
    distances,
    pathLoss,
    prunedBudget,
    bytesFetched: terrain.stats.bytes - bytesBefore,
    requests: terrain.stats.requests - reqBefore,
  };
}

// Worker message loop (only active when running inside a DedicatedWorkerGlobalScope).
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let latestId = 0;
  self.onmessage = async ({ data }) => {
    const { id, type, payload } = data;
    if (type === 'cancel') {
      if (id >= latestId) latestId = id;
      return;
    }
    if (type !== 'sweep') return;
    latestId = id;
    try {
      const result = await runCoverageSweep({
        ...payload,
        isCancelled: () => id !== latestId,
        onProgress: (fraction) => {
          if (id === latestId) self.postMessage({ id, type: 'progress', fraction });
        },
      });
      if (!result || id !== latestId) return;
      const transfer = result.outside ? [] : [result.distances.buffer, result.pathLoss.buffer];
      self.postMessage({ id, type: 'done', result }, transfer);
    } catch (error) {
      if (id === latestId) self.postMessage({ id, type: 'error', message: error?.message ?? String(error) });
    }
  };
}
