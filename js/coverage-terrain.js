// Reads the shared Iceland terrain layers (https://tf5nn.github.io/terrain/v1/)
// directly for single-point coverage sweeps, with zero requests to ArcticDEM S3
// and no changes needed in the terrain repository.
//
// Layers used:
//   medium  1 km cells, single 155 KB file   lookahead pruning & fallback
//   detail  10 m cells, 2 km tiles           nearest 500 m around point A
//   near    40 m cells, 4 km tiles           500 m to 8 km
//   fine    100 m cells, 10 km tiles         8 km to radius (only for unpruned rays)

import { toGrid } from './projection.js';

const CONCURRENCY = 12;

async function gunzip(buffer) {
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Undo row-wise wrapping differences and scale to metres. */
function unpack(bytes, bits, cols, stepMetres) {
  const n = bits === 8 ? bytes.length : bytes.length / 2;
  const out = new Float32Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wrap = bits === 8 ? 0xff : 0xffff;
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const raw = bits === 8 ? bytes[i] : view.getUint16(i * 2, true);
    prev = i % cols === 0 ? raw : (prev + raw) & wrap;
    out[i] = prev * stepMetres;
  }
  return out;
}

/** Undo row-wise differences for detail tiles (preserving noData = 65535 as NaN). */
function unpackDetail(bytes, cols, stepMetres, noData) {
  const n = bytes.length / 2;
  const out = new Float32Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const raw = view.getUint16(i * 2, true);
    prev = i % cols === 0 ? raw : (prev + raw) & 0xffff;
    out[i] = prev === noData ? NaN : prev * stepMetres;
  }
  return out;
}

async function runLimited(jobs, limit) {
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) await jobs[next++]();
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
}

/**
 * Open the shared terrain layers for coverage queries, with in-memory tile caching.
 * @param {string} baseUrl  ending with a slash, e.g. https://tf5nn.github.io/terrain/v1/
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export async function openCoverageTerrain(baseUrl, { fetchImpl = globalThis.fetch } = {}) {
  const stats = { bytes: 0, requests: 0 };
  async function load(path) {
    const response = await fetchImpl(baseUrl + path);
    if (!response.ok) throw new Error(`Terrain file ${path}: HTTP ${response.status}`);
    const buffer = await response.arrayBuffer();
    stats.bytes += buffer.byteLength;
    stats.requests += 1;
    return buffer;
  }

  const manifest = JSON.parse(new TextDecoder().decode(await load('manifest.json')));
  if (manifest.format !== 1) throw new Error('Unknown terrain format');
  const { x0, y0, widthMetres, heightMetres, layers } = manifest;

  const present = {};
  for (const name of ['near', 'fine']) {
    const bits = Uint8Array.from(atob(layers[name].tiles), (c) => c.charCodeAt(0));
    present[name] = (ty, tx) => {
      const L = layers[name];
      if (tx < 0 || ty < 0 || tx >= L.tileCols || ty >= L.tileRows) return false;
      const i = ty * L.tileCols + tx;
      return Boolean((bits[i >> 3] >> (i & 7)) & 1);
    };
  }

  const tiles = new Map(); // "layer/ty_tx" -> Promise<Float32Array | null>
  function tile(name, ty, tx) {
    const key = `${name}/${ty}_${tx}`;
    if (!tiles.has(key)) {
      const L = layers[name];
      tiles.set(
        key,
        present[name](ty, tx)
          ? load(`${key}.bin.gz`)
              .then(gunzip)
              .then((b) => unpack(b, L.bits, L.cellsPerTile, L.heightStepMetres))
              .catch((err) => {
                tiles.delete(key);
                throw err;
              })
          : Promise.resolve(null),
      );
    }
    return tiles.get(key);
  }

  let mediumPromise = null;
  function getMedium() {
    if (!mediumPromise) {
      mediumPromise = load(layers.medium.file)
        .then(gunzip)
        .then((b) => unpack(b, 16, layers.medium.cols, 1))
        .catch((err) => {
          mediumPromise = null;
          throw err;
        });
    }
    return mediumPromise;
  }

  let detailMetaPromise = null;
  const detailTiles = new Map();
  function detailTile(ty, tx) {
    const L = layers.detail;
    if (!L) return Promise.resolve('holes');
    const key = `${ty}_${tx}`;
    if (!detailTiles.has(key)) {
      detailTiles.set(
        key,
        (async () => {
          if (tx < 0 || ty < 0 || tx >= L.tileCols || ty >= L.tileRows) return 'holes';
          detailMetaPromise ??= Promise.all([load(L.tilesFile), load(L.holesFile)]).then((list) =>
            list.map((b) => new Uint8Array(b)),
          );
          const [bits, holes] = await detailMetaPromise;
          const i = ty * L.tileCols + tx;
          if ((holes[i >> 3] >> (i & 7)) & 1) return 'holes';
          if (!((bits[i >> 3] >> (i & 7)) & 1)) return null; // all sea
          const bytes = await gunzip(await load(`detail/${key}.bin.gz`));
          return unpackDetail(bytes, L.cellsPerTile, L.heightStepMetres, L.noData);
        })().catch((err) => {
          detailTiles.delete(key);
          throw err;
        }),
      );
    }
    return detailTiles.get(key);
  }

  const inside = (x, y) => x >= x0 && y >= y0 && x < x0 + widthMetres && y < y0 + heightMetres;

  /** Is (lat, lon) inside Iceland's terrain layers? */
  function covers(lat, lon) {
    const { x, y } = toGrid(lat, lon);
    return inside(x, y);
  }

  /** Sample the 1 km `medium` layer (in RAM once loaded). `blend` interpolates between cells. */
  async function sampleMedium(xs, ys, { blend = false } = {}) {
    const grid = await getMedium();
    const L = layers.medium;
    const cell = L.cellMetres;
    const out = new Float32Array(xs.length);
    for (let i = 0; i < xs.length; i++) {
      const x = xs[i];
      const y = ys[i];
      if (!inside(x, y)) continue; // 0 = sea
      if (!blend) {
        const cx = Math.min(L.cols - 1, Math.floor((x - x0) / cell));
        const cy = Math.min(L.rows - 1, Math.floor((y - y0) / cell));
        out[i] = grid[cy * L.cols + cx];
      } else {
        const fx = Math.max(0, Math.min(L.cols - 1.0001, (x - x0) / cell - 0.5));
        const fy = Math.max(0, Math.min(L.rows - 1.0001, (y - y0) / cell - 0.5));
        const cx = Math.floor(fx);
        const cy = Math.floor(fy);
        const wx = fx - cx;
        const wy = fy - cy;
        const r0 = cy * L.cols;
        const r1 = (cy + 1) * L.cols;
        out[i] =
          grid[r0 + cx] * (1 - wx) * (1 - wy) +
          grid[r0 + cx + 1] * wx * (1 - wy) +
          grid[r1 + cx] * (1 - wx) * wy +
          grid[r1 + cx + 1] * wx * wy;
      }
    }
    return out;
  }

  /**
   * Sample `near` (40 m) or `fine` (100 m) with bilinear blending (0 over sea / outside).
   * Fetches only tiles touched by the requested points, with bounded concurrency.
   */
  async function sampleTiled(name, xs, ys) {
    const L = layers[name];
    const cell = L.cellMetres;
    const per = L.cellsPerTile;
    const cols = L.tileCols * per;
    const rows = L.tileRows * per;
    const out = new Float32Array(xs.length);
    const wanted = new Map(); // numeric key -> [ty, tx]

    const ix = new Int32Array(xs.length);
    const iy = new Int32Array(xs.length);
    const wx = new Float32Array(xs.length);
    const wy = new Float32Array(xs.length);
    const ok = new Uint8Array(xs.length);

    for (let i = 0; i < xs.length; i++) {
      const x = xs[i];
      const y = ys[i];
      if (!inside(x, y)) continue;
      const fx = Math.max(0, Math.min(cols - 1.0001, (x - x0) / cell - 0.5));
      const fy = Math.max(0, Math.min(rows - 1.0001, (y - y0) / cell - 0.5));
      const cx = Math.floor(fx);
      const cy = Math.floor(fy);
      ix[i] = cx;
      iy[i] = cy;
      wx[i] = fx - cx;
      wy[i] = fy - cy;
      ok[i] = 1;
      for (let c = 0; c < 4; c++) {
        const tx = Math.floor((cx + (c & 1)) / per);
        const ty = Math.floor((cy + (c >> 1)) / per);
        const k = ty * 100000 + tx;
        if (!wanted.has(k)) wanted.set(k, [ty, tx]);
      }
    }

    const loaded = new Map();
    const jobs = [...wanted].map(([k, [ty, tx]]) => async () => {
      loaded.set(k, await tile(name, ty, tx));
    });
    await runLimited(jobs, CONCURRENCY);

    for (let i = 0; i < xs.length; i++) {
      if (!ok[i]) continue;
      const cx = ix[i];
      const cy = iy[i];
      let sum = 0;
      for (let c = 0; c < 4; c++) {
        const x1 = cx + (c & 1);
        const y1 = cy + (c >> 1);
        const tx = Math.floor(x1 / per);
        const ty = Math.floor(y1 / per);
        const w = (c & 1 ? wx[i] : 1 - wx[i]) * (c >> 1 ? wy[i] : 1 - wy[i]);
        const data = loaded.get(ty * 100000 + tx);
        if (data) sum += data[(y1 - ty * per) * per + (x1 - tx * per)] * w;
      }
      out[i] = sum;
    }
    return out;
  }

  /**
   * Sample `detail` (10 m) for close-in accuracy around point A, falling back to `near`
   * wherever `detail` has a hole (noData = 65535) or is absent.
   */
  async function sampleDetail(xs, ys) {
    const L = layers.detail;
    if (!L) return sampleTiled('near', xs, ys);
    const cell = L.cellMetres;
    const per = L.cellsPerTile;
    const cols = L.tileCols * per;
    const rows = L.tileRows * per;
    const out = new Float32Array(xs.length);
    const wanted = new Map();

    const ix = new Int32Array(xs.length);
    const iy = new Int32Array(xs.length);
    const wx = new Float32Array(xs.length);
    const wy = new Float32Array(xs.length);
    const ok = new Uint8Array(xs.length);

    for (let i = 0; i < xs.length; i++) {
      const x = xs[i];
      const y = ys[i];
      if (!inside(x, y)) continue;
      const fx = Math.max(0, Math.min(cols - 1.0001, (x - x0) / cell - 0.5));
      const fy = Math.max(0, Math.min(rows - 1.0001, (y - y0) / cell - 0.5));
      const cx = Math.floor(fx);
      const cy = Math.floor(fy);
      ix[i] = cx;
      iy[i] = cy;
      wx[i] = fx - cx;
      wy[i] = fy - cy;
      ok[i] = 1;
      for (let c = 0; c < 4; c++) {
        const tx = Math.floor((cx + (c & 1)) / per);
        const ty = Math.floor((cy + (c >> 1)) / per);
        const k = ty * 100000 + tx;
        if (!wanted.has(k)) wanted.set(k, [ty, tx]);
      }
    }

    const loaded = new Map();
    const jobs = [...wanted].map(([k, [ty, tx]]) => async () => {
      loaded.set(k, await detailTile(ty, tx));
    });
    await runLimited(jobs, CONCURRENCY);

    const holeIdx = [];
    for (let i = 0; i < xs.length; i++) {
      if (!ok[i]) continue;
      const cx = ix[i];
      const cy = iy[i];
      let sum = 0;
      let weightSum = 0;
      for (let c = 0; c < 4; c++) {
        const x1 = cx + (c & 1);
        const y1 = cy + (c >> 1);
        const tx = Math.floor(x1 / per);
        const ty = Math.floor(y1 / per);
        const w = (c & 1 ? wx[i] : 1 - wx[i]) * (c >> 1 ? wy[i] : 1 - wy[i]);
        if (!(w > 0)) continue;
        const data = loaded.get(ty * 100000 + tx);
        if (data === 'holes') continue;
        const v = data ? data[(y1 - ty * per) * per + (x1 - tx * per)] : 0;
        if (Number.isNaN(v)) continue;
        sum += v * w;
        weightSum += w;
      }
      if (weightSum > 0) out[i] = sum / weightSum;
      else {
        out[i] = NaN;
        holeIdx.push(i);
      }
    }

    if (holeIdx.length > 0) {
      const hxs = new Float64Array(holeIdx.length);
      const hys = new Float64Array(holeIdx.length);
      holeIdx.forEach((idx, j) => {
        hxs[j] = xs[idx];
        hys[j] = ys[idx];
      });
      const fallback = await sampleTiled('near', hxs, hys);
      holeIdx.forEach((idx, j) => {
        out[idx] = fallback[j];
      });
    }
    return out;
  }

  /** Point elevation above sea level at (lat, lon) using detail (10 m) with near fallback. */
  async function heightAt(lat, lon) {
    const { x, y } = toGrid(lat, lon);
    return (await sampleDetail([x], [y]))[0];
  }

  return { manifest, covers, heightAt, sampleMedium, sampleTiled, sampleDetail, stats };
}
