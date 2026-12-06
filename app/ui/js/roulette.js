// Code caché (↑ ↑ ↓ ↓ ← → ← → B A) : une machine à sous fait défiler les titres likés, s'arrête sur l'un d'eux et le lance.
import { request, log } from './bridge.js';
import { likedLibrary } from './liked-library.js';
import { el, pickImage, artistNames } from './dom.js';
import * as player from './player.js';

const CODE = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'b', 'a'];
const REEL_LENGTH = 40;
const WINNER_INDEX = REEL_LENGTH - 3;
const ROW_HEIGHT = 72;
const COVER_SIZE = 56;
const SPIN_MS = 4200;
const SPIN_REDUCED_MS = 400;
const SPIN_EASING = 'cubic-bezier(0.12, 0.8, 0.2, 1.02)';
const PLAY_DELAY_MS = 700;

let progress = 0;
let open = null;

const isTyping = (target) => target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

function shuffled(list) {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

function row(track) {
  const url = pickImage(track.album?.images, COVER_SIZE);
  const cover = url ? el('img', { class: 'slot-cover', attrs: { src: url, alt: '', draggable: 'false' } }) : el('i', { class: 'slot-cover' });
  return el('div', { class: 'slot-row' }, [
    cover,
    el('div', { class: 'slot-text' }, [el('strong', { text: track.name ?? '' }), el('span', { text: artistNames(track.artists) })]),
  ]);
}

function close() {
  if (!open) return;
  const node = open;
  open = null;
  node.classList.add('is-leaving');
  setTimeout(() => node.remove(), 220);
}

async function spin(overlay, pool) {
  const reelTracks = shuffled(pool).slice(0, REEL_LENGTH);
  while (reelTracks.length < REEL_LENGTH) reelTracks.push(...shuffled(pool).slice(0, REEL_LENGTH - reelTracks.length));
  const winner = reelTracks[WINNER_INDEX];
  const rows = reelTracks.map(row);
  const reel = el('div', { class: 'slot-reel' }, rows);
  const status = overlay.querySelector('.slot-status');
  const again = overlay.querySelector('.slot-again');
  overlay.querySelector('.slot-window').replaceChildren(reel);
  status.textContent = 'Ça tourne…';
  again.disabled = true;

  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const distance = (WINNER_INDEX - 1) * ROW_HEIGHT;
  await reel.animate([{ transform: 'translateY(0)' }, { transform: `translateY(-${distance}px)` }], {
    duration: reduced ? SPIN_REDUCED_MS : SPIN_MS,
    easing: reduced ? 'ease-out' : SPIN_EASING,
    fill: 'forwards',
  }).finished.catch(() => {});
  if (open !== overlay) return;

  rows[WINNER_INDEX].classList.add('is-won');
  status.textContent = `Ça tombe sur ${winner.name}`;
  again.disabled = false;
  setTimeout(() => {
    if (open !== overlay || !winner.uri) return;
    player.play({ uris: [winner.uri] }).catch((error) => log(`machine à sous : lecture refusée (${error.status ?? error.name})`));
  }, PLAY_DELAY_MS);
}

async function launch() {
  if (open) return;
  const liked = ((await likedLibrary()) ?? []).filter((track) => track.is_playable !== false);
  if (liked.length < 2) {
    log('machine à sous : pas assez de titres likés');
    return;
  }
  const again = el('button', { class: 'slot-again', text: 'Relancer', attrs: { type: 'button' } });
  const overlay = el('div', { class: 'slot', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Machine à sous' } }, [
    el('div', { class: 'slot-machine' }, [
      el('p', { class: 'slot-title', text: 'Jackpot musical' }),
      el('div', { class: 'slot-frame' }, [el('div', { class: 'slot-window' })]),
      el('p', { class: 'slot-status', attrs: { 'aria-live': 'polite' } }),
      el('div', { class: 'slot-actions' }, [again, el('button', { class: 'slot-close', text: 'Fermer', attrs: { type: 'button' } })]),
    ]),
  ]);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay || event.target.closest('.slot-close')) close();
  });
  again.addEventListener('click', () => spin(overlay, liked));
  document.body.append(overlay);
  open = overlay;
  log(`machine à sous : ${liked.length} titres en jeu`);
  spin(overlay, liked);
}

export function initRoulette() {
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && open) {
      close();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    // Un ↑ de trop au début ne fait pas tout rater : on reste à « ↑ ↑ ».
    if (key === CODE[progress]) progress += 1;
    else if (key === 'ArrowUp' && progress === 2) progress = 2;
    else progress = key === CODE[0] ? 1 : 0;
    if (progress === CODE.length) {
      progress = 0;
      launch().catch((error) => log(`machine à sous : ${error.message}`));
    }
  });
}
