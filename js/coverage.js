// Manages the single-point radio coverage heatmap overlay on the Leaflet map.
//
// Runs the radial sweep in js/coverage-worker.js (falling back to the main thread
// if module workers are unavailable) and caches the polar path-loss grid for point A.
// Tweaking power, antenna gain, cable loss or receiver sensitivity recolors the
// cached canvas in ~15 ms without refetching terrain tiles.

import {
  COVERAGE_PALETTE,
  MIN_COVERAGE_RADIUS,
  autoRadius,
  linkBudget,
  rasterizeCoverage,
  reachedRadius,
} from './coverage-math.js';
import { runCoverageSweep } from './coverage-worker.js';

const CANVAS_SIZE = 640;

/**
 * Create a coverage heatmap controller bound to a Leaflet map.
 * @param {{ L: any, map: any, layersUrl: string, onState?: (info: any) => void }} options
 */
export function createCoverage({ L, map, layersUrl, onState }) {
  let active = false;
  let overlay = null;
  let cache = null; // last completed sweep { key, sweep }
  let worker = null;
  let workerFailed = false;
  let runId = 0;
  let lastArgs = null; // { a, radio, theme }

  function ensureWorker() {
    if (workerFailed || typeof Worker === 'undefined') return null;
    if (!worker) {
      try {
        worker = new Worker(new URL('./coverage-worker.js', import.meta.url), { type: 'module' });
      } catch {
        workerFailed = true;
        return null;
      }
    }
    return worker;
  }

  function removeOverlay() {
    if (overlay) {
      overlay.remove();
      overlay = null;
    }
  }

  function sweepKey(a, radio) {
    return `${a.lat.toFixed(5)},${a.lon.toFixed(5)},${radio.heightA},${radio.heightB},${radio.freqMHz},${radio.k}`;
  }

  function paint(sweep, radio, theme) {
    const { budget, oneWay } = linkBudget(radio);
    const actualMetres = reachedRadius({
      distances: sweep.distances,
      pathLoss: sweep.pathLoss,
      numRays: sweep.numRays,
      budget,
    });
    // Tight-fit the canvas around the actual signal extent (with a small 4% margin so edges breathe)
    // so short-range radios stay sharp while high-site links extend naturally up to 350 km.
    const displayRadius =
      actualMetres > 0
        ? Math.min(sweep.radiusMetres, Math.max(MIN_COVERAGE_RADIUS, Math.ceil((actualMetres * 1.04) / 1000) * 1000))
        : MIN_COVERAGE_RADIUS;
    const palette = theme === 'dark' ? COVERAGE_PALETTE.dark : COVERAGE_PALETTE.light;
    const { rgba, width, height, bounds } = rasterizeCoverage({
      lat: sweep.lat,
      lon: sweep.lon,
      radiusMetres: displayRadius,
      numRays: sweep.numRays,
      distances: sweep.distances,
      pathLoss: sweep.pathLoss,
      budget,
      size: CANVAS_SIZE,
      palette,
    });
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    const url = canvas.toDataURL('image/png');
    const leafletBounds = [
      [bounds.south, bounds.west],
      [bounds.north, bounds.east],
    ];
    removeOverlay();
    overlay = L.imageOverlay(url, leafletBounds, { interactive: false, opacity: 1 }).addTo(map);
    onState?.({
      status: 'ready',
      radiusMetres: actualMetres,
      sweepRadiusMetres: sweep.radiusMetres,
      oneWay,
      bytesFetched: sweep.bytesFetched,
    });
  }

  function runInWorker(id, payload) {
    const w = ensureWorker();
    if (!w) {
      return runCoverageSweep({
        ...payload,
        isCancelled: () => id !== runId || !active,
        onProgress: (fraction) => {
          if (id === runId && active) onState?.({ status: 'loading', fraction });
        },
      });
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        w.removeEventListener('message', onMsg);
        w.removeEventListener('error', onErr);
      };
      const onMsg = ({ data }) => {
        if (data.id !== id) return;
        if (data.type === 'progress') {
          if (active) onState?.({ status: 'loading', fraction: data.fraction });
        } else if (data.type === 'done') {
          cleanup();
          resolve(data.result);
        } else if (data.type === 'error') {
          cleanup();
          reject(new Error(data.message));
        }
      };
      const onErr = () => {
        cleanup();
        workerFailed = true;
        w.terminate();
        worker = null;
        // Fall back quietly to running on the page.
        runCoverageSweep({
          ...payload,
          isCancelled: () => id !== runId || !active,
          onProgress: (fraction) => {
            if (id === runId && active) onState?.({ status: 'loading', fraction });
          },
        }).then(resolve, reject);
      };
      w.addEventListener('message', onMsg);
      w.addEventListener('error', onErr);
      w.postMessage({ id, type: 'sweep', payload });
    });
  }

  function cancelPending() {
    runId += 1;
    if (worker) worker.postMessage({ id: runId, type: 'cancel' });
  }

  /**
   * Compute or recolor coverage for point A and resolved radio settings.
   * @param {{ lat: number, lon: number } | null} a
   * @param {any} radio
   * @param {'light' | 'dark'} theme
   */
  async function update(a, radio, theme) {
    lastArgs = a ? { a, radio, theme } : null;
    if (!active) return;
    if (!a) {
      clear();
      return;
    }
    const key = sweepKey(a, radio);
    const { budget } = linkBudget(radio);
    const neededRadius = autoRadius(radio);
    // Reuse the cached polar sweep whenever geometry & frequency are unchanged and the new
    // link budget does not exceed what the cached sweep was pruned/computed for.
    if (
      cache &&
      cache.key === key &&
      neededRadius <= cache.sweep.radiusMetres &&
      budget <= cache.sweep.prunedBudget
    ) {
      paint(cache.sweep, radio, theme);
      return;
    }

    cancelPending();
    const id = runId;
    onState?.({ status: 'loading', fraction: 0 });
    try {
      const sweep = await runInWorker(id, { baseUrl: layersUrl, lat: a.lat, lon: a.lon, radio });
      if (!sweep || id !== runId || !active) return;
      if (sweep.outside) {
        removeOverlay();
        onState?.({ status: 'outside' });
        return;
      }
      cache = { key, sweep };
      paint(sweep, radio, theme);
    } catch (error) {
      if (id !== runId || !active) return;
      console.warn('Could not compute coverage heatmap', error);
      removeOverlay();
      onState?.({ status: 'error', error });
    }
  }

  function setActive(on, a, radio, theme) {
    active = Boolean(on);
    if (!active) {
      cancelPending();
      removeOverlay();
      onState?.({ status: 'off' });
      return;
    }
    update(a, radio, theme);
  }

  function recolor(theme) {
    if (!active || !lastArgs || !cache) return;
    lastArgs = { ...lastArgs, theme };
    paint(cache.sweep, lastArgs.radio, theme);
  }

  function clear() {
    active = false;
    cancelPending();
    removeOverlay();
    onState?.({ status: 'off' });
  }

  return {
    get active() {
      return active;
    },
    setActive,
    update,
    recolor,
    clear,
  };
}
