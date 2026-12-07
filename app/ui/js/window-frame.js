import { send } from './bridge.js';
import { el } from './dom.js';

// Windows : la fenêtre n'a plus de cadre. Les boutons de fenêtre sont posés à gauche comme sur Mac, avec les
// glyphes de Windows, et des bords invisibles permettent de redimensionner.
const EDGES = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
const SVG_NS = 'http://www.w3.org/2000/svg';
const GLYPHS = {
  minimize: ['M1 5.5h9'],
  maximize: ['M1.5 1.5h8v8h-8z'],
  restore: ['M3.5 1.5h6v6', 'M1.5 3.5h6v6h-6z'],
  close: ['M1.5 1.5l8 8', 'M9.5 1.5l-8 8'],
};
const LABELS = { minimize: 'Réduire', maximize: 'Agrandir', restore: 'Niveau inférieur', close: 'Fermer' };

function glyph(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 11 11');
  svg.setAttribute('width', '11');
  svg.setAttribute('height', '11');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of GLYPHS[name]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1');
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
  const zoom = windowButton('maximize', 'zoom');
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
  return el('div', { class: 'window-controls' }, [windowButton('close', 'close', 'is-close'), windowButton('minimize', 'minimize'), zoom]);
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
  window.addEventListener('resize', sync);
  sync();
  document.body.append(frame);
}
