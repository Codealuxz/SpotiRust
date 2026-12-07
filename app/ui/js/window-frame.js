import { send } from './bridge.js';
import { el } from './dom.js';

// Windows : la fenêtre n'a plus de cadre. Les boutons de fenêtre reprennent les pastilles du Mac, à la même place,
// et des bords invisibles permettent de redimensionner.
const EDGES = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
const SVG_NS = 'http://www.w3.org/2000/svg';
const GLYPHS = {
  minimize: ['M2.5 5.5h6'],
  maximize: ['M5.5 2.5v6', 'M2.5 5.5h6'],
  restore: ['M2.5 5.5h6'],
  close: ['M3 3l5 5', 'M8 3l-5 5'],
};
const LABELS = { minimize: 'Réduire', maximize: 'Agrandir', restore: 'Niveau inférieur', close: 'Fermer' };

function glyph(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 11 11');
  svg.setAttribute('width', '8');
  svg.setAttribute('height', '8');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of GLYPHS[name]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linecap', 'round');
    svg.append(path);
  }
  return svg;
}

const isMaximized = () => window.outerWidth >= screen.availWidth && window.outerHeight >= screen.availHeight;

function windowButton(name, message, extraClass = '') {
  const button = el('button', {
    class: `window-button ${extraClass}`.trim(),
    attrs: { type: 'button', title: LABELS[name], 'aria-label': LABELS[name] },
    on: { mousedown: (event) => event.stopPropagation(), click: () => send(message) },
  });
  button.append(glyph(name));
  return button;
}

export function windowControls() {
  const zoom = windowButton('maximize', 'zoom', 'is-zoom');
  const paint = () => {
    const name = isMaximized() ? 'restore' : 'maximize';
    if (zoom.dataset.shown === name) return;
    zoom.dataset.shown = name;
    zoom.title = LABELS[name];
    zoom.setAttribute('aria-label', LABELS[name]);
    zoom.replaceChildren(glyph(name));
  };
  window.addEventListener('resize', paint);
  paint();
  return el('div', { class: 'window-controls' }, [windowButton('close', 'close', 'is-close'), windowButton('minimize', 'minimize', 'is-minimize'), zoom]);
}

export function initWindowFrame() {
  const edges = EDGES.map((edge) => el('div', {
    class: `window-edge is-${edge}`,
    attrs: { 'aria-hidden': 'true' },
    on: { mousedown: (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      send('resize', { edge });
    } },
  }));
  const frame = el('div', { class: 'window-edges' }, edges);
  const sync = () => document.documentElement.classList.toggle('is-maximized', isMaximized());
  const focus = () => document.documentElement.classList.toggle('is-blurred', !document.hasFocus());
  window.addEventListener('focus', focus);
  window.addEventListener('blur', focus);
  focus();
  window.addEventListener('resize', sync);
  sync();
  document.body.append(frame);
}
