import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COVERAGE_PALETTE,
  autoRadius,
  buildDistances,
  coverageBounds,
  coverageRings,
  farthestReachable,
  linkBudget,
  rasterizeCoverage,
  reachedRadius,
  sweepRay,
} from '../js/coverage-math.js';
import { STANDARD_K, deltaBullingtonLoss, earthBulge, freeSpaceLoss, linkEstimate } from '../js/radio.js';

const near = (actual, expected, tol, label = '') =>
  assert.ok(Math.abs(actual - expected) <= tol, `${label}: expected ${expected} ± ${tol}, got ${actual}`);

const radio2m = {
  freqMHz: 145.5,
  powerA: 5,
  powerB: 5,
  gainA: -3,
  gainB: -3,
  cableA: 0,
  cableB: 0,
  sensA: -119,
  sensB: -119,
  heightA: 1.5,
  heightB: 1.5,
  k: STANDARD_K,
};

test('linkBudget and autoRadius match radio.js and clamp sensibly', () => {
  // 5 W = 36.99 dBm, gains -6 dB, sens -119 dBm => budget = 149.99 dB
  const { budget, oneWay } = linkBudget(radio2m);
  near(budget, 149.99, 0.02);
  assert.equal(oneWay, null);
  assert.equal(autoRadius(radio2m), 350000); // free-space range > 350 km -> clamped to 350 km

  // Weak 5 GHz link runs out of free-space budget around ~20 km -> auto radius shrinks
  const wifi = {
    freqMHz: 5500,
    powerA: 0.1,
    powerB: 0.1,
    gainA: 8,
    gainB: 8,
    cableA: 0,
    cableB: 0,
    sensA: -92,
    sensB: -92,
    heightA: 8,
    heightB: 8,
    k: STANDARD_K,
  };
  // budget = 20 + 16 + 92 = 128 dB; FSL(1 km, 5500 MHz) = 107.26 dB -> ~10.9 km -> 11 km
  assert.equal(autoRadius(wifi), 11000);

  // One-way broadcast uses active direction only
  const fm = { ...radio2m, freqMHz: 98, powerA: 1000, powerB: 0, gainA: 7, gainB: -2, sensA: -95, sensB: -95 };
  assert.equal(linkBudget(fm).oneWay, 'aToB');
  near(linkBudget(fm).budget, 60 + 5 + 95, 0.05);
});

test('convex-hull ray sweep matches deltaBullingtonLoss from radio.js across terrain shapes', () => {
  const distances = Float32Array.from({ length: 200 }, (_, i) => (i + 1) * 100); // 100 m .. 20 km

  // Build terrain with: a ridge at 5 km, a valley at 8 km, a taller ridge at 12 km, and flat land to 20 km.
  const ground = new Float32Array(distances.length);
  for (let i = 0; i < distances.length; i++) {
    const d = distances[i];
    const ridge1 = 220 * Math.exp(-(((d - 5000) / 700) ** 2));
    const ridge2 = 380 * Math.exp(-(((d - 12000) / 1000) ** 2));
    ground[i] = 20 + ridge1 + ridge2;
  }

  const groundA = 30;
  const heightA = 10;
  const heightB = 2;
  const freqMHz = 145.5;
  const { pathLoss } = sweepRay({ distances, ground, groundA, heightA, heightB, freqMHz, k: STANDARD_K });

  // Compare against radio.js deltaBullingtonLoss + freeSpaceLoss at several distances:
  // before ridge1, behind ridge1 (valley), atop ridge2, and behind ridge2.
  for (const idx of [25, 55, 75, 119, 150, 199]) {
    const subDist = new Float64Array(idx + 2);
    const subGround = new Float32Array(idx + 2);
    subDist[0] = 0;
    subGround[0] = groundA;
    for (let j = 0; j <= idx; j++) {
      subDist[j + 1] = distances[j];
      subGround[j + 1] = ground[j];
    }
    const total = subDist[idx + 1];
    const terrain = new Float64Array(idx + 2);
    for (let j = 0; j < idx + 2; j++) {
      terrain[j] = subGround[j] + earthBulge(subDist[j], total - subDist[j], STANDARD_K);
    }
    const refDelta = deltaBullingtonLoss({
      distances: subDist,
      ground: subGround,
      terrain,
      heightA,
      heightB,
      freqMHz,
      k: STANDARD_K,
    });
    const expected = freeSpaceLoss(freqMHz, total) + refDelta.total;
    near(pathLoss[idx], expected, 0.05, `at ${total} m`);
  }
});

test('early-stop lookahead prunes behind a steep wall, but keeps taller peaks, shadow recovery and downward views', () => {
  // 1. Steep 600 m mountain wall at 5 km; lowland (<= 100 m) behind it out to 80 km -> pruned at 868 MHz.
  const innerD = Float32Array.from({ length: 80 }, (_, i) => (i + 1) * 100);
  const wallG = new Float32Array(innerD.length).fill(10);
  wallG[49] = 600; // 5 km wall
  const { state: wallState } = sweepRay({
    distances: innerD,
    ground: wallG,
    groundA: 10,
    heightA: 2,
    heightB: 2,
    freqMHz: 868,
    k: STANDARD_K,
  });
  const medDist = Float32Array.from({ length: 72 }, (_, i) => (i + 9) * 1000); // 9..80 km
  const lowland = new Float32Array(medDist.length).fill(50);
  assert.equal(
    farthestReachable(wallState, { mediumDistances: medDist, mediumHeights: lowland, maxPathLoss: 145 }),
    0,
    'steep 600 m wall at 5 km should prune lowland behind it at 868 MHz',
  );

  // 2. Low 150 m hill at 5 km, tall 1200 m mountain at 30 km -> NOT pruned, reaches past 30 km.
  const hillG = new Float32Array(innerD.length).fill(10);
  hillG[49] = 150;
  const { state: hillState } = sweepRay({
    distances: innerD,
    ground: hillG,
    groundA: 10,
    heightA: 2,
    heightB: 2,
    freqMHz: 868,
    k: STANDARD_K,
  });
  const withPeak = new Float32Array(medDist.length).fill(50);
  withPeak[21] = 1200; // at 30 km
  const reachPeak = farthestReachable(hillState, { mediumDistances: medDist, mediumHeights: withPeak, maxPathLoss: 145 });
  assert.ok(reachPeak >= 30000, `must reach the 30 km mountain, got ${reachPeak}`);

  // 3. Mountaintop (1000 m) looking down over a local ledge (900 m at 2 km) toward flat sea out to 40 km -> NOT pruned.
  const ledgeG = new Float32Array(innerD.length).fill(0);
  ledgeG[19] = 900; // 2 km ledge
  const { state: topState } = sweepRay({
    distances: innerD,
    ground: ledgeG,
    groundA: 1000,
    heightA: 10,
    heightB: 2,
    freqMHz: 145.5,
    k: STANDARD_K,
  });
  const sea = new Float32Array(medDist.length).fill(0);
  const reachSea = farthestReachable(topState, { mediumDistances: medDist, mediumHeights: sea, maxPathLoss: 150 });
  assert.ok(reachSea >= 40000, `mountaintop looking down to sea must not be pruned, got ${reachSea}`);
});

test('rasterizeCoverage maps Solid, Good, Marginal and transparent Unlikely onto Web Mercator', () => {
  const distances = buildDistances(10000);
  const numRays = 72;
  const pathLoss = new Float32Array(numRays * distances.length);
  // Make loss rise smoothly with distance: 120 dB near A -> 160 dB at 10 km.
  for (let r = 0; r < numRays; r++) {
    for (let i = 0; i < distances.length; i++) {
      pathLoss[r * distances.length + i] = 120 + (40 * distances[i]) / 10000;
    }
  }
  const { rgba, width, height, bounds } = rasterizeCoverage({
    lat: 64.15,
    lon: -21.94,
    radiusMetres: 10000,
    numRays,
    distances,
    pathLoss,
    budget: 150, // Solid < 2.5 km, Good 2.5..5 km, Marginal 5..7.5 km, Unlikely > 7.5 km
    size: 64,
    palette: COVERAGE_PALETTE.light,
  });
  assert.equal(rgba.length, width * height * 4);
  assert.ok(bounds.north > 64.15 && bounds.south < 64.15 && bounds.east > -21.94 && bounds.west < -21.94);

  // Centre pixel should be Solid green; corner outside circle should be transparent.
  const mid = (32 * 64 + 32) * 4;
  assert.deepEqual([...rgba.subarray(mid, mid + 4)], COVERAGE_PALETTE.light.solid);
  assert.equal(rgba[3], 0, 'corner outside radius should be transparent');

  // Rings cover up to requested radius.
  const rings = coverageRings(30000);
  assert.equal(rings[0].from, 0);
  assert.equal(rings[rings.length - 1].to, 30000);
});

test('sweepRay matches linkEstimate free-space + Delta-Bullington on short and beyond-horizon flat sea', () => {
  for (const [distM, hA, hB] of [
    [20000, 50, 10],
    [220000, 515, 1.5],
  ]) {
    const distances = buildDistances(distM);
    const ground = new Float32Array(distances.length).fill(0);
    const { pathLoss } = sweepRay({
      distances,
      ground,
      groundA: 0,
      heightA: hA,
      heightB: hB,
      freqMHz: 145.5,
      k: STANDARD_K,
    });
    const fullDist = Float64Array.from([0, ...distances]);
    const fullGround = new Float32Array(fullDist.length).fill(0);
    const link = linkEstimate({
      distances: fullDist,
      ground: fullGround,
      radio: { ...radio2m, heightA: hA, heightB: hB },
    });
    const expected = link.freeSpaceLoss + link.deltaBullington.total;
    near(pathLoss[distances.length - 1], expected, 0.05, `${distM / 1000} km flat sea`);
  }
  const b = coverageBounds(64.15, -21.94, 20000);
  assert.ok(b.east - b.west > b.north - b.south, 'high latitude bounds are wider in longitude degrees');
});

test('reachedRadius finds farthest positive-margin distance for tight canvas fitting', () => {
  const distances = buildDistances(350000);
  assert.equal(distances[distances.length - 1], 350000);
  const numRays = 4;
  const n = distances.length;
  const pathLoss = new Float32Array(numRays * n).fill(200);
  // Ray 2 stays under budget (150 dB) out to ~42 km, others die by 10 km.
  for (let i = 0; i < n; i++) {
    if (distances[i] <= 10000) pathLoss[0 * n + i] = 140;
    if (distances[i] <= 42000) pathLoss[2 * n + i] = 148;
  }
  const reached = reachedRadius({ distances, pathLoss, numRays, budget: 150 });
  assert.ok(reached >= 41750 && reached <= 42000, `expected ~42 km, got ${reached}`);
  assert.equal(reachedRadius({ distances, pathLoss, numRays, budget: 100 }), 0);
});
