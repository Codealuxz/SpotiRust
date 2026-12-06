// Code caché (↑ ↑ ↓ ↓ ← → ← → B A), ou bouton de l'accueil : une roue de pochettes de titres likés tourne,
// s'arrête sous le pointeur du haut, affiche le titre au centre et le lance.
import { log } from './bridge.js';
import { likedLibrary } from './liked-library.js';
import { el, pickImage, artistNames } from './dom.js';
import * as player from './player.js';

const CODE = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'b', 'a'];
const SEGMENTS = 12;
const STEP = 360 / SEGMENTS;
const VIEW = 400;
const CENTER = VIEW / 2;
const RADIUS = 194;
const COVER_RING = 142;
const COVER_SIZE = 64;
const HUB_RADIUS = 78;
const TURNS = 5;
// Le pointeur ne tombe jamais pile sur une séparation.
const LANDING_SPREAD = 0.6;
const SPIN_MS = 5200;
const SPIN_REDUCED_MS = 400;
const SPIN_EASING = 'cubic-bezier(0.15, 0.85, 0.22, 1)';
const PLAY_DELAY_MS = 700;
const SVG_NS = 'http://www.w3.org/2000/svg';
// Après le titre gagnant, la lecture continue sur les titres likés mélangés.
const FOLLOW_UP = 99;
const LIKED_SOURCE = { uri: 'spotify:collection', name: 'Titres likés' };

let progress = 0;
let open = null;
let angle = 0;

const isTyping = (target) => target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

function svg(tag, attrs = {}, children = []) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  node.append(...children);
  return node;
}

function shuffled(list) {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

function point(degrees, radius) {
  const radians = ((degrees - 90) * Math.PI) / 180;
  return [CENTER + Math.cos(radians) * radius, CENTER + Math.sin(radians) * radius];
}

// Part i : centrée sur i × STEP degrés, mesurés depuis le haut dans le sens des aiguilles.
function wedge(index) {
  const [x1, y1] = point(index * STEP - STEP / 2, RADIUS);
  const [x2, y2] = point(index * STEP + STEP / 2, RADIUS);
  return svg('path', { class: `wheel-wedge${index % 2 ? ' is-alt' : ''}`, d: `M${CENTER} ${CENTER}L${x1} ${y1}A${RADIUS} ${RADIUS} 0 0 1 ${x2} ${y2}Z` });
}

function segmentCover(track, index) {
  const url = pickImage(track.album?.images, COVER_SIZE * 2);
  const x = CENTER - COVER_SIZE / 2;
  const y = CENTER - COVER_RING - COVER_SIZE / 2;
  const art = url
    ? svg('image', { href: url, x, y, width: COVER_SIZE, height: COVER_SIZE, 'clip-path': 'url(#wheel-clip)', preserveAspectRatio: 'xMidYMid slice' })
    : svg('rect', { class: 'wheel-blank', x, y, width: COVER_SIZE, height: COVER_SIZE, rx: 12 });
  return svg('g', { class: 'wheel-slot', transform: `rotate(${index * STEP} ${CENTER} ${CENTER})` }, [art]);
}

function wheelOf(tracks) {
  const clip = svg('clipPath', { id: 'wheel-clip', clipPathUnits: 'objectBoundingBox' }, [svg('rect', { x: 0, y: 0, width: 1, height: 1, rx: 0.2 })]);
  return svg('svg', { class: 'wheel-disc', viewBox: `0 0 ${VIEW} ${VIEW}`, 'aria-hidden': 'true' }, [
    svg('defs', {}, [clip]),
    ...tracks.map((_, index) => wedge(index)),
    ...tracks.map(segmentCover),
    svg('circle', { class: 'wheel-rim', cx: CENTER, cy: CENTER, r: RADIUS }),
  ]);
}

function hubOf(track) {
  if (!track) return [el('span', { class: 'wheel-hub-hint', text: 'Prêt ?' })];
  const url = pickImage(track.album?.images, HUB_RADIUS * 2);
  return [
    url ? el('img', { class: 'wheel-hub-cover', attrs: { src: url, alt: '', draggable: 'false' } }) : null,
    el('strong', { text: track.name ?? '' }),
    el('span', { text: artistNames(track.artists) }),
  ];
}

function close() {
  if (!open) return;
  const node = open;
  open = null;
  node.classList.add('is-leaving');
  setTimeout(() => node.remove(), 220);
}

// Le pointeur sursaute à chaque part qui passe dessous.
function followTicks(disc, pointer, animation) {
  let lastSegment = null;
  const frame = () => {
    if (animation.playState !== 'running') return;
    const matrix = new DOMMatrix(getComputedStyle(disc).transform);
    const turned = ((Math.atan2(matrix.b, matrix.a) * 180) / Math.PI + 360) % 360;
    const segment = Math.floor(((360 - turned + STEP / 2) % 360) / STEP);
    if (lastSegment !== null && segment !== lastSegment) pointer.animate([{ transform: 'rotate(-18deg)' }, { transform: 'rotate(0)' }], { duration: 140, easing: 'ease-out' });
    lastSegment = segment;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

async function spin(overlay, pool) {
  const tracks = shuffled(pool).slice(0, SEGMENTS);
  while (tracks.length < SEGMENTS) tracks.push(...shuffled(pool).slice(0, SEGMENTS - tracks.length));
  const winnerIndex = Math.floor(Math.random() * SEGMENTS);
  const winner = tracks[winnerIndex];
  const disc = wheelOf(tracks);
  const hub = overlay.querySelector('.wheel-hub');
  const status = overlay.querySelector('.slot-status');
  const again = overlay.querySelector('.slot-again');
  const pointer = overlay.querySelector('.wheel-pointer');
  overlay.querySelector('.wheel-spin').replaceChildren(disc);
  hub.classList.remove('is-won');
  hub.replaceChildren(...hubOf(null));
  status.textContent = 'Ça tourne…';
  again.disabled = true;

  // Rotation qui amène la part gagnante sous le pointeur, après quelques tours complets.
  const start = angle % 360;
  const jitter = (Math.random() - 0.5) * STEP * LANDING_SPREAD;
  const landing = (((-winnerIndex * STEP + jitter - start) % 360) + 360) % 360;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const end = start + (reduced ? 0 : TURNS * 360) + landing;
  angle = end;
  const animation = disc.animate([{ transform: `rotate(${start}deg)` }, { transform: `rotate(${end}deg)` }], {
    duration: reduced ? SPIN_REDUCED_MS : SPIN_MS,
    easing: reduced ? 'ease-out' : SPIN_EASING,
    fill: 'forwards',
  });
  if (!reduced) followTicks(disc, pointer, animation);
  await animation.finished.catch(() => {});
  if (open !== overlay) return;

  disc.querySelectorAll('.wheel-slot')[winnerIndex]?.classList.add('is-won');
  hub.replaceChildren(...hubOf(winner));
  hub.classList.add('is-won');
  status.textContent = `Ça tombe sur ${winner.name}`;
  again.disabled = false;
  setTimeout(() => {
    if (open !== overlay || !winner.uri) return;
    const rest = shuffled(pool.filter((track) => track.uri && track.uri !== winner.uri)).slice(0, FOLLOW_UP).map((track) => track.uri);
    player.play({ uris: [winner.uri, ...rest], source: LIKED_SOURCE }).catch((error) => log(`roue : lecture refusée (${error.status ?? error.name})`));
  }, PLAY_DELAY_MS);
}

export async function openJackpot() {
  if (open) return;
  const liked = ((await likedLibrary()) ?? []).filter((track) => track.is_playable !== false);
  if (liked.length < 2) {
    log('roue : pas assez de titres likés');
    return;
  }
  const again = el('button', { class: 'slot-again', text: 'Spin', attrs: { type: 'button' } });
  const overlay = el('div', { class: 'slot', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Jackpot musical' } }, [
    el('div', { class: 'slot-machine' }, [
      el('p', { class: 'slot-title', text: 'Jackpot musical' }),
      el('div', { class: 'wheel' }, [
        el('div', { class: 'wheel-spin' }),
        el('div', { class: 'wheel-hub', attrs: { 'aria-live': 'polite' } }),
        el('i', { class: 'wheel-pointer', attrs: { 'aria-hidden': 'true' } }),
      ]),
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
  log(`roue : ${liked.length} titres en jeu`);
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
      openJackpot().catch((error) => log(`roue : ${error.message}`));
    }
  });
}
