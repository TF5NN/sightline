// The look-around view: the terrain as seen from point A, with the stations and
// point B marked where they stand. Dragging (or the arrow keys) turns the view; pinching (or
// Ctrl and the wheel, a laptop's trackpad pinch, or + and −) zooms it.
//
// It is drawn in three layers inside the element it is given:
//   back   an <svg>: the sky and the elevation grid
//   middle a <canvas>: the terrain, drawn by the shared terrain code's view.js
//          (github.com/TF5NN/terrain): ground shaded by distance, with lines
//          along the skyline and the ridges in front of it
//   front  an <svg>: the level line, compass marks, stations and point B
// The maths for the marks is in panorama.js, the same projection view.js uses,
// so they line up with the terrain. Where view.js cannot be loaded, the terrain
// is drawn as before: one flat shape under the skyline, in the back <svg>.

import { t } from './i18n.js';
import { compass, frame, ground, horizonAngle, line, project } from './panorama.js';

const WIDTH = 400;
const HEIGHT = 300;
const FIELD = 110; // degrees across the view, unzoomed
const MIN_FIELD = 20; // zoomed in all the way: about 5.5 times
const MAX_FIELD = 140; // zoomed out all the way
const MAX_PITCH = 75;
const MIN_PITCH = -30; // from a mountain, much of what there is to see is below the level line
const RAD = Math.PI / 180;
const turn = (degrees) => ((degrees % 360) + 360) % 360;
const escape = (text) => String(text).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
const ring = (el) => Array.from({ length: 121 }, (_, i) => ({ az: i * 3, el }));
const CARDINAL = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
// The compass letter for 0, 45, 90 … degrees, in the page's language (N, NA, A … in Icelandic).
const cardinal = (az) => t(`compass.${CARDINAL[az / 45]}`);

/** How the terrain is drawn: the shared code's standard preset (see the terrain repository's README). */
const PRESET = 'standard';

/**
 * @typedef {{ az: number, el: number, label: string, kind: 'good' | 'marginal' | 'unlikely' | 'b' }} Mark
 *   something to point out: a station (coloured by whether A can work it) or point B
 */

/** Keeps a field of view within the zoom's reach. */
const fieldWithin = (field) => Math.max(MIN_FIELD, Math.min(MAX_FIELD, field));
const pitchWithin = (pitch) => Math.max(MIN_PITCH, Math.min(MAX_PITCH, pitch));

/** The direction at a point of the picture: the reverse of project() (stereographic, as panorama.js). */
function directionAt(camera, f, px, py) {
  const X = (px - f.width / 2) / (2 * f.scale), Y = (f.height / 2 - py) / (2 * f.scale), r2 = X * X + Y * Y;
  const x = (2 * X) / (1 + r2), y = (2 * Y) / (1 + r2), z = (1 - r2) / (1 + r2), p = camera.pitch * RAD;
  const up = y * Math.cos(p) + z * Math.sin(p), ahead = -y * Math.sin(p) + z * Math.cos(p);
  return { az: turn(camera.yaw + Math.atan2(x, ahead) / RAD), el: Math.asin(Math.max(-1, Math.min(1, up))) / RAD };
}

/**
 * The camera zoomed to `field` degrees across, turned so that the direction `target` lands on the
 * point (px, py) of the picture: under the fingers of a pinch, or the mouse.
 */
export function zoomedTo(camera, field, target, px, py) {
  let next = { ...camera, field: fieldWithin(field) };
  const f = frame(WIDTH, HEIGHT, next.field), perPixel = 1 / f.scale / RAD;
  for (let i = 0; i < 4; i++) { // a few small corrections: near enough to exact after two
    const p = project(next, f, target.az, target.el);
    if (!p) break;
    next = { ...next, yaw: turn(next.yaw + (p[0] - px) * perPixel), pitch: pitchWithin(next.pitch - (p[1] - py) * perPixel) };
  }
  return next;
}

/**
 * The picture for one direction of view, as SVG markup in two parts: what lies behind the terrain
 * (the sky and the grid) and what lies in front of it (the level line, compass marks, stations and B).
 * @param {{ yaw: number, pitch: number, field?: number }} camera  field: degrees across, 110 unless zoomed
 * @param {{ angles: ArrayLike<number>, stepDegrees: number }} horizon
 * @param {Mark[]} marks
 * @param {{ ground?: boolean }} [options]  ground: also draw the terrain as one flat shape, at the end of back
 * @returns {{ back: string, front: string }}
 */
export function layers(camera, horizon, marks, { ground: withGround = false } = {}) {
  const field = camera.field ?? FIELD;
  const view = frame(WIDTH, HEIGHT, field);
  const at = (az, el, margin = 30) => {
    const p = project(camera, view, az, el);
    return p && p[0] > -margin && p[0] < WIDTH + margin && p[1] > -margin && p[1] < HEIGHT + margin ? p : null;
  };
  const back = [`<rect width="${WIDTH}" height="${HEIGHT}" class="look-sky"/>`];
  for (const el of [30, 60]) back.push(`<path d="${line(camera, view, ring(el))}" class="look-grid" stroke-dasharray="3 4"/>`);
  for (const az of [0, 90, 180, 270]) {
    back.push(`<path d="${line(camera, view, Array.from({ length: 31 }, (_, i) => ({ az, el: i * 3 })))}" class="look-grid"/>`);
    const high = at(az, 76);
    if (high) back.push(`<text x="${(high[0] + 3).toFixed(1)}" y="${high[1].toFixed(1)}" class="look-degree">${cardinal(az)}</text>`);
  }
  for (const el of [30, 60]) {
    const p = at(camera.yaw, el);
    if (p) back.push(`<text x="${(p[0] + 4).toFixed(1)}" y="${(p[1] - 3).toFixed(1)}" class="look-degree">${el}°</text>`);
  }
  if (withGround) back.push(`<path d="${ground(camera, view, horizon)}" class="look-ground"/>`);

  const front = [`<path d="${line(camera, view, ring(0))}" class="look-level"/>`];
  // Zoomed in, a tick every 5 degrees, so there are still a few in view.
  for (let az = 0; az < 360; az += field < 45 ? 5 : 15) {
    const a = at(az, 0);
    const b = at(az, -1.5);
    const label = at(az, -5);
    if (!a || !b) continue;
    front.push(`<path d="M${a[0].toFixed(1)},${a[1].toFixed(1)}L${b[0].toFixed(1)},${b[1].toFixed(1)}" class="look-tick"/>`);
    if (label) {
      const main = az % 45 === 0;
      front.push(`<text x="${label[0].toFixed(1)}" y="${(label[1] + 3).toFixed(1)}" text-anchor="middle" class="${main ? 'look-cardinal' : 'look-bearing'}">${main ? cardinal(az) : `${az}°`}</text>`);
    }
  }
  // Stations and point B: a stalk from the skyline (or the level line) to a dot, with a name.
  // A blocked one is drawn where it stands, behind the ground, so the direction is still shown.
  const placed = [];
  for (const mark of marks) {
    const p = at(mark.az, mark.el, 0);
    if (!p) continue;
    const top = Math.min(p[1], at(mark.az, Math.max(mark.el, horizonAngle(horizon, mark.az)), 60)?.[1] ?? p[1]);
    placed.push({ mark, p, x: Math.max(24, Math.min(WIDTH - 24, p[0])), y: top - 9 });
  }
  // Names that would run into each other are stepped upwards, left to right.
  placed.sort((a, b) => a.x - b.x);
  placed.forEach((item, i) => {
    for (let lift = 0; lift < 4; lift++) {
      const y = item.y - lift * 9;
      if (!placed.slice(0, i).some((other) => Math.abs(other.x - item.x) < (other.mark.label.length + item.mark.label.length) * 2.2 + 4 && Math.abs(other.y - y) < 8)) {
        item.y = y;
        break;
      }
    }
  });
  for (const { mark, p, x, y } of placed) {
    front.push(
      `<g class="look-mark look-${mark.kind}">` +
        `<path d="M${p[0].toFixed(1)},${p[1].toFixed(1)}V${(y + 3).toFixed(1)}"/>` +
        `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="3.5"/>` +
        `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle">${escape(mark.label)}</text>` +
        '</g>',
    );
  }
  return { back: back.join(''), front: front.join('') };
}

/**
 * The whole picture for one direction of view as one piece of SVG markup, the terrain drawn as
 * one flat shape: the view as it is without the shared drawing code.
 * @param {{ yaw: number, pitch: number }} camera
 * @param {{ angles: ArrayLike<number>, stepDegrees: number }} horizon
 * @param {Mark[]} marks
 */
export function picture(camera, horizon, marks) {
  const { back, front } = layers(camera, horizon, marks, { ground: true });
  return back + front;
}

/** One line under the picture: which way the view faces, and how far it is zoomed in, if at all. */
export const facingWords = (camera) => {
  const pitch = Math.round(camera.pitch);
  const words = t(pitch < 0 ? 'look.facingDown' : 'look.facing', { direction: t(`compass.${compass(camera.yaw)}`), bearing: Math.round(camera.yaw) % 360, pitch: Math.abs(pitch) });
  const zoom = Math.round((FIELD / (camera.field ?? FIELD)) * 10) / 10;
  return zoom === 1 ? words : `${words} · ${zoom}×`;
};

/** The terrain's colours, from the stylesheet (--look-near, --look-far, --look-sea, --look-ice, --look-line), so they follow the theme. */
function paletteFrom(element) {
  const style = getComputedStyle(element);
  const read = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
  return { near: read('--look-near', '#3b4732'), far: read('--look-far', '#a9b9c6'), sea: read('--look-sea', '#35566f'), ice: read('--look-ice', '#f2f5f7'), line: read('--look-line', '#1d2419'), ground: read('--ground', '#b9c4b3') };
}

/**
 * Make an element into a look-around view.
 * @param {HTMLElement} element  an empty element; the view fills it, at 4:3
 * @param {HTMLElement} facing where "Looking NNE · 20° · 10° up" is written
 * @param {{ viewUrl?: () => string, initialMode?: 'shaded' | 'sat' | 'osm', onTileStatus?: (info: { mode: string, loaded: number, total: number }) => void }} [options]
 * @returns {{
 *   horizonOptions: () => Promise<object>,
 *   show: (horizon: object, marks: Mark[], yaw: number, mesh?: object | null) => Promise<boolean>,
 *   setMode: (mode: 'shaded' | 'sat' | 'osm') => void,
 *   getMode: () => string,
 *   hasMesh: () => boolean,
 *   setCamera: (next: { yaw?: number, pitch?: number, field?: number }) => void,
 *   refresh: () => void,
 * }}
 */
export function createLookAround(element, facing, options = {}) {
  let camera = { yaw: 0, pitch: 12, field: FIELD };
  let horizon = null;
  let marks = [];
  let meshData = null;
  let mode = options.initialMode ?? 'shaded'; // 'shaded' | 'sat' | 'osm'
  let drag = null; // one finger (or the mouse) down: turning
  let pinch = null; // two fingers down: zooming
  const pointers = new Map(); // pointerId -> where it is
  const ns = 'http://www.w3.org/2000/svg';
  const back = document.createElementNS(ns, 'svg');
  const front = document.createElementNS(ns, 'svg');
  const meshCanvas = document.createElement('canvas');
  const canvas = document.createElement('canvas');
  for (const svg of [back, front]) {
    svg.setAttribute('viewBox', `0 0 ${WIDTH} ${HEIGHT}`);
    svg.setAttribute('aria-hidden', 'true');
  }
  back.classList.add('look-back');
  front.classList.add('look-front');
  meshCanvas.classList.add('look-mesh');
  meshCanvas.hidden = true;
  canvas.classList.add('look-terrain');
  canvas.hidden = true;
  element.replaceChildren(back, meshCanvas, canvas, front);

  // The shared drawing code (view.js from TF5NN/terrain), loaded on first use.
  let shared = null; // Promise<{ module, settings } | null>
  let terrainView = null; // view.js's classic view, fallback when mesh isn't available
  let meshView = null; // view.js's 3D polar mesh WebGL view, once made
  let meshFailed = false;
  let drawn = 'flat'; // 'mesh' | 'terrain' | 'flat'
  const isDark = () => document.documentElement.dataset.theme === 'dark';

  function loadShared() {
    if (!shared && options.viewUrl) {
      const attempt = import(/* @vite-ignore */ options.viewUrl())
        .then((module) => ({ module, settings: module.settingsFor(PRESET, { sea: true, ice: true, palette: paletteFrom(element) }) }))
        .catch((error) => {
          console.warn('Could not load the terrain drawing; drawing the plain skyline instead', error);
          if (shared === attempt) shared = null;
          return null;
        });
      shared = attempt;
    }
    return shared ?? Promise.resolve(null);
  }

  function ensureMeshView(module) {
    if (meshView || meshFailed || typeof module?.createMeshView !== 'function') return meshView;
    try {
      meshView = module.createMeshView(meshCanvas, {
        mode,
        palette: paletteFrom(element),
        dark: isDark(),
        onDraw: drawMarks,
        onTileStatus: options.onTileStatus,
      });
      if (!meshView) meshFailed = true;
    } catch (error) {
      console.warn('Could not start 3D terrain mesh WebGL renderer; falling back to classic view', error);
      meshFailed = true;
    }
    return meshView;
  }

  /** Draw the marks (and, without a WebGL view, the flat terrain) for the camera as it is. */
  function drawMarks() {
    if (!horizon) return;
    const parts = layers(camera, horizon, marks, { ground: drawn === 'flat' });
    back.innerHTML = parts.back;
    front.innerHTML = parts.front;
    facing.textContent = facingWords(camera);
    element.setAttribute('aria-label', t('look.aria', { direction: t(`compass.${compass(camera.yaw)}`), pitch: Math.round(camera.pitch) }));
  }
  function draw() {
    if (drawn === 'mesh' && meshView) {
      meshView.setCamera({ yaw: camera.yaw, pitch: camera.pitch, fieldDegrees: camera.field });
    } else if (drawn === 'terrain' && terrainView) {
      terrainView.setCamera({ yaw: camera.yaw, pitch: camera.pitch, fieldDegrees: camera.field });
    } else {
      drawMarks();
    }
  }
  const move = (yaw, pitch) => {
    camera = { ...camera, yaw: turn(yaw), pitch: pitchWithin(pitch) };
    draw();
  };
  /** Zoom to `field`, keeping what is at the point (px, py) of the picture where it is. */
  const zoomAround = (field, px, py) => {
    camera = zoomedTo(camera, field, directionAt(camera, frame(WIDTH, HEIGHT, camera.field), px, py), px, py);
    draw();
  };
  /** A point on the page, in the picture's own units (400 × 300). */
  const inPicture = (clientX, clientY) => {
    const r = element.getBoundingClientRect();
    return [((clientX - r.left) / r.width) * WIDTH, ((clientY - r.top) / r.height) * HEIGHT];
  };

  // One finger turns the view, two zoom it. When fingers come and go, the gesture starts again
  // from where things are, so nothing jumps.
  const gap = ([a, b]) => Math.hypot(a.x - b.x, a.y - b.y);
  const middle = ([a, b]) => inPicture((a.x + b.x) / 2, (a.y + b.y) / 2);
  function startGesture() {
    const down = [...pointers.values()];
    drag = null;
    pinch = null;
    // A pinch holds on to the direction between the fingers: it stays between them as they spread
    // or close, and follows them when they move together.
    if (down.length >= 2) {
      const [px, py] = middle(down);
      pinch = { gap: Math.max(1, gap(down)), field: camera.field, target: directionAt(camera, frame(WIDTH, HEIGHT, camera.field), px, py) };
    }
    else if (down.length === 1) {
      // Degrees turned per pixel dragged, so the scene follows the finger near the centre.
      const perPixel = (WIDTH / element.getBoundingClientRect().width / frame(WIDTH, HEIGHT, camera.field).scale) * (180 / Math.PI);
      drag = { x: down[0].x, y: down[0].y, camera, perPixel };
    }
  }
  element.addEventListener('pointerdown', (event) => {
    element.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    startGesture();
  });
  element.addEventListener('pointermove', (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinch) {
      const down = [...pointers.values()], [px, py] = middle(down);
      camera = zoomedTo(camera, (pinch.field * pinch.gap) / Math.max(1, gap(down)), pinch.target, px, py);
      draw();
    }
    else if (drag) move(drag.camera.yaw - (event.clientX - drag.x) * drag.perPixel, drag.camera.pitch + (event.clientY - drag.y) * drag.perPixel);
  });
  for (const type of ['pointerup', 'pointercancel']) {
    element.addEventListener(type, (event) => {
      pointers.delete(event.pointerId);
      startGesture();
    });
  }
  // A laptop's trackpad pinch arrives as the wheel with Ctrl held, as does Ctrl and a mouse wheel.
  // The wheel alone still scrolls the page.
  element.addEventListener('wheel', (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    zoomAround(camera.field * Math.exp(event.deltaY * 0.01), ...inPicture(event.clientX, event.clientY));
  }, { passive: false });
  element.addEventListener('keydown', (event) => {
    const step = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, 5], ArrowDown: [0, -5] }[event.key];
    const scale = { '+': 0.8, '=': 0.8, '-': 1.25, '_': 1.25 }[event.key];
    if (!step && !scale) return;
    event.preventDefault();
    if (step) move(camera.yaw + step[0] * (camera.field / FIELD), camera.pitch + step[1] * (camera.field / FIELD));
    else {
      // Towards the skyline straight ahead, where there is something to see, or the middle.
      const sky = horizon && project(camera, frame(WIDTH, HEIGHT, camera.field), camera.yaw, horizonAngle(horizon, camera.yaw));
      zoomAround(camera.field * scale, WIDTH / 2, sky && sky[1] > 0 && sky[1] < HEIGHT ? sky[1] : HEIGHT / 2);
    }
  });
  // The terrain's colours follow the light and dark theme.
  document.addEventListener('themechange', () => {
    const pal = paletteFrom(element);
    if (terrainView) terrainView.setSettings({ palette: pal });
    if (meshView) meshView.setTheme({ palette: pal, dark: isDark() });
  });

  function applyRendererVisibility(hasClassic) {
    const useMesh = Boolean(meshData && meshView);
    if (useMesh) {
      drawn = 'mesh';
      meshCanvas.hidden = false;
      canvas.hidden = true;
      meshView.setTheme({ palette: paletteFrom(element), dark: isDark() });
      meshView.setMode(mode);
      meshView.setCamera({ yaw: camera.yaw, pitch: camera.pitch, fieldDegrees: camera.field });
    } else if (hasClassic) {
      drawn = 'terrain';
      meshCanvas.hidden = true;
      canvas.hidden = false;
      terrainView?.setCamera({ yaw: camera.yaw, pitch: camera.pitch, fieldDegrees: camera.field });
    } else {
      drawn = 'flat';
      meshCanvas.hidden = true;
      canvas.hidden = true;
    }
    drawMarks();
  }

  let classicReady = false;

  return {
    /** The options for the terrain's horizon() that the drawing needs: with depth when view.js is there. */
    async horizonOptions() {
      const s = await loadShared();
      return s ? s.module.horizonOptions(s.settings) : { closeDetail: true };
    },
    getMode: () => mode,
    hasMesh: () => drawn === 'mesh',
    setMode(nextMode) {
      mode = nextMode;
      if (horizon) applyRendererVisibility(classicReady);
    },
    setCamera(next) {
      camera = {
        yaw: next.yaw !== undefined ? turn(next.yaw) : camera.yaw,
        pitch: next.pitch !== undefined ? pitchWithin(next.pitch) : camera.pitch,
        field: next.field !== undefined ? fieldWithin(next.field) : camera.field,
      };
      draw();
    },
    /** Draw it again as it is, in the page's language (after the EN / IS switch). */
    refresh: drawMarks,
    async show(newHorizon, newMarks, yaw, newMesh = null) {
      horizon = newHorizon;
      marks = newMarks;
      meshData = newMesh;
      const s = await loadShared();
      const mv = meshData && s ? ensureMeshView(s.module) : null;
      classicReady = Boolean(!mv && s && horizon.depth);
      if (mv) {
        mv.setTheme({ palette: paletteFrom(element), dark: isDark() });
        mv.setMesh(meshData);
      } else if (classicReady) {
        const settings = { ...s.settings, palette: paletteFrom(element) };
        terrainView ??= s.module.createView(canvas, { settings, camera: { yaw, pitch: 12, fieldDegrees: FIELD }, onDraw: drawMarks });
        terrainView.setSettings({ palette: settings.palette });
        terrainView.setScene(s.module.buildScene(horizon, settings));
      }
      camera = { yaw: turn(yaw), pitch: 12, field: FIELD }; // each look starts unzoomed
      applyRendererVisibility(classicReady);
      return drawn === 'mesh';
    },
  };
}
