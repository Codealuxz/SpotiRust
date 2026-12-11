// Mini-lecteur de la barre des menus : il affiche l'état que la fenêtre principale lui transmet et renvoie ses boutons comme actions.
import { el } from './dom.js';
import { icon } from './icons.js';
import { applyTheme } from './theme.js';

const COVER_SIZE = 58;
const send = (action) => window.ipc.postMessage(JSON.stringify({ action }));
const clock = (ms) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

applyTheme();
const root = document.getElementById('mini');
const cover = el('img', { class: 'mini-cover', attrs: { alt: '', width: COVER_SIZE, height: COVER_SIZE } });
const title = el('div', { class: 'mini-title' });
const artist = el('div', { class: 'mini-artist' });
const elapsed = el('span');
const total = el('span');
const fill = el('i', { class: 'mini-fill' });
const button = (name, label, action, extra = '') => el('button', { class: `mini-button ${extra}`.trim(), attrs: { type: 'button', title: label, 'aria-label': label }, on: { click: () => send(action) } }, [icon(name, extra ? 20 : 18)]);
const toggle = button('play', 'Lecture', 'toggle', 'is-main');
const like = button('heartFilled', 'Ajouter aux Titres likés', 'like');
const empty = el('p', { class: 'mini-empty', text: 'Rien en lecture' });
const player = [
  el('div', { class: 'mini-top' }, [cover, el('div', { class: 'mini-text' }, [title, artist]), el('button', { class: 'mini-open', attrs: { type: 'button', title: 'Ouvrir SpotiRust', 'aria-label': 'Ouvrir SpotiRust' }, on: { click: () => send('show') } }, [icon('share', 16)])]),
  el('div', { class: 'mini-time' }, [elapsed, el('div', { class: 'mini-bar' }, [fill]), total]),
  el('div', { class: 'mini-controls' }, [button('previous', 'Titre précédent', 'previous'), toggle, button('next', 'Titre suivant', 'next'), like]),
];

let state = null;
let receivedAt = 0;

function tick() {
  if (!state?.duration) return;
  const position = Math.min(state.duration, state.position + (state.playing ? performance.now() - receivedAt : 0));
  elapsed.textContent = clock(position);
  fill.style.transform = `scaleX(${(position / state.duration).toFixed(4)})`;
}

window.__mini = (next) => {
  const changed = next.cover !== state?.cover;
  state = next;
  receivedAt = performance.now();
  if (!next.title) {
    root.replaceChildren(empty);
    return;
  }
  if (root.firstChild === empty || !root.firstChild) root.replaceChildren(...player);
  title.textContent = next.title;
  artist.textContent = next.artist;
  total.textContent = clock(next.duration);
  if (changed) {
    cover.classList.add('is-swapping');
    if (/^https:\/\/[a-z0-9.-]+\.(?:scdn\.co|spotifycdn\.com)\//.test(next.cover ?? '')) cover.src = next.cover;
    else cover.removeAttribute('src');
    cover.onload = () => cover.classList.remove('is-swapping');
    if (!cover.getAttribute('src')) cover.classList.remove('is-swapping');
  }
  toggle.replaceChildren(icon(next.playing ? 'pause' : 'play', 20));
  toggle.setAttribute('aria-label', next.playing ? 'Pause' : 'Lecture');
  like.classList.toggle('is-liked', next.liked);
  like.replaceChildren(icon('heartFilled', 18));
  like.setAttribute('aria-label', next.liked ? 'Retirer des Titres likés' : 'Ajouter aux Titres likés');
  tick();
};

root.replaceChildren(empty);
// En pause, chaque nouvel état redessine déjà le mini-lecteur : la minuterie ne sert qu'à faire avancer la barre.
setInterval(() => {
  if (state?.playing && !document.hidden) tick();
}, 500);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') send('mini-close');
  if (event.key === ' ') {
    event.preventDefault();
    send('toggle');
  }
});
send('mini-ready');
