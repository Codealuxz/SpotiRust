import { el, pickImage } from './dom.js';

// Pochette en grand : elle part de sa place dans le panneau, s'incline vers le curseur et porte un reflet qui le suit.
const VIEW_SIZE = 640;
const MAX_TILT_DEG = 14;
// Part du chemin parcourue à chaque image : la pochette rattrape le curseur avec un léger retard, sans à-coup.
const FOLLOW = 0.12;
const OPEN_MS = 420;
const CLOSE_MS = 260;
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

let current = null;

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function openCoverViewer(images, label, origin = null) {
  const url = pickImage(images, VIEW_SIZE * window.devicePixelRatio);
  if (!url || current) return;
  const still = reducedMotion();
  const image = el('img', { class: 'cover-viewer-image', attrs: { src: url, alt: label ?? '', draggable: 'false' } });
  const glare = el('div', { class: 'cover-viewer-glare', attrs: { 'aria-hidden': 'true' } });
  const card = el('div', { class: 'cover-viewer-card' }, [image, glare]);
  const veil = el('div', { class: 'cover-viewer', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': label ? `Pochette de ${label}` : 'Pochette', tabindex: '-1' } }, [card]);

  const target = { x: 0.5, y: 0.5 };
  const shown = { x: 0.5, y: 0.5 };
  let frame = 0;

  function paint() {
    shown.x += (target.x - shown.x) * FOLLOW;
    shown.y += (target.y - shown.y) * FOLLOW;
    card.style.transform = `rotateX(${(0.5 - shown.y) * MAX_TILT_DEG * 2}deg) rotateY(${(shown.x - 0.5) * MAX_TILT_DEG * 2}deg)`;
    glare.style.transform = `translate(${(shown.x - 0.5) * 100}%, ${(shown.y - 0.5) * 100}%)`;
    const settled = Math.abs(target.x - shown.x) < 0.001 && Math.abs(target.y - shown.y) < 0.001;
    frame = settled ? 0 : requestAnimationFrame(paint);
  }

  function onMove(event) {
    if (still) return;
    target.x = Math.min(1, Math.max(0, event.clientX / window.innerWidth));
    target.y = Math.min(1, Math.max(0, event.clientY / window.innerHeight));
    if (!frame) frame = requestAnimationFrame(paint);
  }

  function close() {
    if (!current) return;
    current = null;
    cancelAnimationFrame(frame);
    document.removeEventListener('keydown', onKey, true);
    veil.removeEventListener('pointermove', onMove);
    veil.classList.add('is-leaving');
    card.animate([{ opacity: 1 }, { opacity: 0, scale: 0.92 }], { duration: still ? 0 : CLOSE_MS, easing: EASE, fill: 'forwards' });
    setTimeout(() => {
      veil.remove();
      origin?.focus?.({ preventScroll: true });
    }, still ? 0 : CLOSE_MS);
  }

  function onKey(event) {
    if (event.key !== 'Escape' && event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }

  veil.addEventListener('pointermove', onMove);
  veil.addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);
  document.body.append(veil);
  veil.focus({ preventScroll: true });
  current = { close };

  // Départ depuis la pochette du panneau : même place, même taille, puis elle grandit jusqu'au centre.
  const from = origin?.getBoundingClientRect();
  const to = card.getBoundingClientRect();
  if (!still && from?.width && to.width) {
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    card.animate([
      { translate: `${dx}px ${dy}px`, scale: from.width / to.width, opacity: 0.6 },
      { translate: '0 0', scale: 1, opacity: 1 },
    ], { duration: OPEN_MS, easing: EASE });
  }
}
