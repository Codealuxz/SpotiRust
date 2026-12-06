// Playlists en cours de remplissage : la page de la playlist et la liste latérale en montrent l'avancée.
import { el } from './dom.js';

const builds = new Map();
const listeners = new Set();

const emit = (id) => {
  for (const listener of listeners) listener(id, builds.get(id) ?? null);
};

export function onBuild(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const buildOf = (id) => builds.get(id) ?? null;

// `step(texte, fait, total)` fait avancer la barre ; `finish()` la retire, la page se recharge alors.
export function startBuild(id) {
  builds.set(id, { text: 'Préparation…', done: 0, total: 0 });
  emit(id);
  return {
    step(text, done = 0, total = 0) {
      if (!builds.has(id)) return;
      builds.set(id, { text, done, total });
      emit(id);
    },
    finish() {
      builds.delete(id);
      emit(id);
    },
  };
}

const SKELETON_ROWS = 8;

// Bandeau d'avancée et lignes fantômes qui se remplissent, posés en haut de la page de la playlist.
export function buildPanel(id, onDone) {
  const text = el('span', { class: 'build-text' });
  const count = el('span', { class: 'build-count' });
  const fill = el('i', { class: 'build-fill' });
  const rows = Array.from({ length: SKELETON_ROWS }, (_, index) => {
    const row = el('div', { class: 'build-row' }, [el('i', { class: 'build-thumb' }), el('i', { class: 'build-line' }), el('i', { class: 'build-line is-short' })]);
    row.style.setProperty('--i', index);
    return row;
  });
  const node = el('div', { class: 'build', attrs: { role: 'status', 'aria-live': 'polite' } }, [
    el('div', { class: 'build-head' }, [el('i', { class: 'build-dot' }), text, count]),
    el('div', { class: 'build-bar' }, [fill]),
    el('div', { class: 'build-rows' }, rows),
  ]);

  function show(build) {
    text.textContent = build.text;
    const ratio = build.total ? Math.min(1, build.done / build.total) : 0;
    count.textContent = build.total ? `${build.done} / ${build.total}` : '';
    fill.style.transform = `scaleX(${ratio.toFixed(3)})`;
    node.classList.toggle('is-unknown', !build.total);
    rows.forEach((row, index) => row.classList.toggle('is-filled', build.total > 0 && index < Math.round(ratio * SKELETON_ROWS)));
  }

  show(buildOf(id) ?? { text: 'Préparation…', done: 0, total: 0 });
  const stop = onBuild((changed, build) => {
    if (changed !== id) return;
    if (build) {
      show(build);
      return;
    }
    stop();
    if (!node.isConnected) return;
    node.classList.add('is-done');
    setTimeout(onDone, 420);
  });
  return node;
}
