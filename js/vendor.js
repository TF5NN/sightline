// Loads large browser libraries (Plotly, geotiff.js) on demand rather than blocking
// the opening map. Each script is loaded at most once; a transient failure is cleared
// so the next call tries again.

const loaded = new Map();

/**
 * Load a classic vendor script once and return the global it installs.
 * @param {string} src
 * @param {string} globalName
 * @returns {Promise<any>}
 */
function loadScript(src, globalName) {
  if (globalThis[globalName]) return Promise.resolve(globalThis[globalName]);
  if (loaded.has(src)) return loaded.get(src);
  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => {
      if (globalThis[globalName]) resolve(globalThis[globalName]);
      else reject(new Error(`${src} loaded without defining ${globalName}`));
    };
    script.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.append(script);
  }).catch((error) => {
    if (loaded.get(src) === promise) loaded.delete(src);
    throw error;
  });
  loaded.set(src, promise);
  return promise;
}

export const loadPlotly = () => loadScript('vendor/plotly-basic.min.js', 'Plotly');
export const loadGeoTIFF = () => loadScript('vendor/geotiff.js', 'GeoTIFF');
