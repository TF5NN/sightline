// The look-around view: the terrain as seen from point A, with the stations and
// point B marked where they stand. Dragging (or the arrow keys) turns the view.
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
const FIELD = 110; // degrees across the view, as frame() assumes
const MAX_PITCH = 75;
const view = frame(WIDTH, HEIGHT, FIELD);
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

/**
 * The picture for one direction of view, as SVG markup in two parts: what lies behind the terrain
 * (the sky and the grid) and what lies in front of it (the level line, compass marks, stations and B).
 * @param {{ yaw: number, pitch: number }} camera
 * @param {{ angles: ArrayLike<number>, stepDegrees: number }} horizon
 * @param {Mark[]} marks
 * @param {{ ground?: boolean }} [options]  ground: also draw the terrain as one flat shape, at the end of back
 * @returns {{ back: string, front: string }}
 */
export function layers(camera, horizon, marks, { ground: withGround = false } = {}) {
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
  for (let az = 0; az < 360; az += 15) {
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

/** One line under the picture: which way the view faces. */
export const facingWords = (camera) =>
  t('look.facing', { direction: t(`compass.${compass(camera.yaw)}`), bearing: Math.round(camera.yaw) % 360, pitch: Math.round(camera.pitch) });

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
 * @param {{ viewUrl?: () => string }} [options]  where the shared terrain code's view.js is
 * @returns {{
 *   horizonOptions: () => Promise<object>,
 *   show: (horizon: object, marks: Mark[], yaw: number) => Promise<void>,
 *   refresh: () => void,
 * }}
 */
export function createLookAround(element, facing, options = {}) {
  let camera = { yaw: 0, pitch: 12 };
  let horizon = null;
  let marks = [];
  let drag = null;
  const ns = 'http://www.w3.org/2000/svg';
  const back = document.createElementNS(ns, 'svg');
  const front = document.createElementNS(ns, 'svg');
  const canvas = document.createElement('canvas');
  for (const svg of [back, front]) {
    svg.setAttribute('viewBox', `0 0 ${WIDTH} ${HEIGHT}`);
    svg.setAttribute('aria-hidden', 'true');
  }
  back.classList.add('look-back');
  front.classList.add('look-front');
  canvas.classList.add('look-terrain');
  canvas.hidden = true;
  element.replaceChildren(back, canvas, front);

  // The shared drawing code, loaded on first use: null when it cannot be had, and then the old drawing.
  let shared = null; // Promise<{ module, settings } | null>
  let terrainView = null; // view.js's view, once made
  let drawn = 'flat'; // how the terrain is drawn: 'terrain' (view.js on the canvas) or 'flat' (one shape in the svg)
  function loadShared() {
    if (!shared && options.viewUrl) {
      shared = import(/* @vite-ignore */ options.viewUrl())
        .then((module) => ({ module, settings: module.settingsFor(PRESET, { sea: true, ice: true, palette: paletteFrom(element) }) }))
        .catch((error) => {
          console.warn('Could not load the terrain drawing; drawing the plain skyline instead', error);
          return null;
        });
    }
    return shared ?? Promise.resolve(null);
  }

  /** Draw the marks (and, without view.js, the flat terrain) for the camera as it is. */
  function drawMarks() {
    if (!horizon) return;
    const parts = layers(camera, horizon, marks, { ground: drawn !== 'terrain' });
    back.innerHTML = parts.back;
    front.innerHTML = parts.front;
    facing.textContent = facingWords(camera);
    element.setAttribute('aria-label', t('look.aria', { direction: t(`compass.${compass(camera.yaw)}`), pitch: Math.round(camera.pitch) }));
  }
  function draw() {
    // With view.js the marks are drawn when it draws the terrain, in the same frame, so the two never part.
    if (drawn === 'terrain') terrainView.setCamera({ yaw: camera.yaw, pitch: camera.pitch, fieldDegrees: FIELD });
    else drawMarks();
  }
  const move = (yaw, pitch) => {
    camera = { yaw: turn(yaw), pitch: Math.max(0, Math.min(MAX_PITCH, pitch)) };
    draw();
  };
  element.addEventListener('pointerdown', (event) => {
    element.setPointerCapture(event.pointerId);
    // Degrees turned per pixel dragged, so the scene follows the finger near the centre.
    const perPixel = (WIDTH / element.getBoundingClientRect().width / view.scale) * (180 / Math.PI);
    drag = { x: event.clientX, y: event.clientY, camera, perPixel };
  });
  element.addEventListener('pointermove', (event) => {
    if (drag) move(drag.camera.yaw - (event.clientX - drag.x) * drag.perPixel, drag.camera.pitch + (event.clientY - drag.y) * drag.perPixel);
  });
  for (const type of ['pointerup', 'pointercancel']) element.addEventListener(type, () => (drag = null));
  element.addEventListener('keydown', (event) => {
    const step = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, 5], ArrowDown: [0, -5] }[event.key];
    if (!step) return;
    event.preventDefault();
    move(camera.yaw + step[0], camera.pitch + step[1]);
  });
  // The terrain's colours follow the light and dark theme.
  document.addEventListener('themechange', () => {
    if (terrainView) terrainView.setSettings({ palette: paletteFrom(element) });
  });

  return {
    /** The options for the terrain's horizon() that the drawing needs: with depth when view.js is there. */
    async horizonOptions() {
      const s = await loadShared();
      return s ? s.module.horizonOptions(s.settings) : { closeDetail: true };
    },
    /** Draw it again as it is, in the page's language (after the EN / IS switch). */
    refresh: drawMarks,
    async show(newHorizon, newMarks, yaw) {
      horizon = newHorizon;
      marks = newMarks;
      const s = await loadShared();
      drawn = s && horizon.depth ? 'terrain' : 'flat';
      canvas.hidden = drawn !== 'terrain';
      if (drawn === 'terrain') {
        const settings = { ...s.settings, palette: paletteFrom(element) };
        terrainView ??= s.module.createView(canvas, { settings, camera: { yaw, pitch: 12, fieldDegrees: FIELD }, onDraw: drawMarks });
        terrainView.setSettings({ palette: settings.palette });
        terrainView.setScene(s.module.buildScene(horizon, settings));
      }
      move(yaw, 12);
      drawMarks();
    },
  };
}
