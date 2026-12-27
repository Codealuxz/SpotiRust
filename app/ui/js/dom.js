const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
// Marge au-dessus de la taille affichée : une image juste à la taille ressort molle une fois réduite, et floue au survol agrandi.
const OVERSAMPLE = 1.25;
// Vignettes (lignes, menu, mosaïques) : la 64 px suffit à l'œil, alors que la 300 px suivante pèse 22 fois plus une fois décodée.
const SMALL_NEEDED = 100;
const SMALL_TOLERANCE = 0.85;
const HD_COVERS_KEY = 'spotirust.hdCovers';
let hdCovers = localStorage.getItem(HD_COVERS_KEY) === '1';

export const hdCoversEnabled = () => hdCovers;

export function setHdCovers(on) {
  hdCovers = on;
  localStorage.setItem(HD_COVERS_KEY, on ? '1' : '0');
}

export function el(tag, options = {}, children = []) {
  const node = document.createElement(tag);
  if (options.class) node.className = options.class;
  if (options.text !== undefined) node.textContent = options.text;
  for (const [name, value] of Object.entries(options.attrs ?? {})) {
    if (value !== null && value !== undefined && value !== false) node.setAttribute(name, value === true ? '' : value);
  }
  for (const [name, handler] of Object.entries(options.on ?? {})) node.addEventListener(name, handler);
  for (const child of [].concat(children)) {
    if (child) node.append(child);
  }
  return node;
}

export function clear(node) {
  node.replaceChildren();
}

export function formatDuration(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return '0:00';
  const totalSeconds = Math.floor(milliseconds / MS_PER_SECOND);
  const seconds = String(totalSeconds % SECONDS_PER_MINUTE).padStart(2, '0');
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  if (minutes < MINUTES_PER_HOUR) return `${minutes}:${seconds}`;
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  return `${hours}:${String(minutes % MINUTES_PER_HOUR).padStart(2, '0')}:${seconds}`;
}

// Spotify trie les images de la plus grande à la plus petite : on prend la plus petite qui suffit.
// La tolérance évite de décoder du 640 px pour une vignette, ce qui pèse lourd en mémoire.
export function pickImage(images, minimumSize) {
  if (!Array.isArray(images) || images.length === 0) return null;
  if (hdCovers) return images.reduce((best, image) => ((image.width ?? 0) > (best.width ?? 0) ? image : best), images[0]).url ?? null;
  const needed = minimumSize <= SMALL_NEEDED ? minimumSize * SMALL_TOLERANCE : minimumSize * OVERSAMPLE;
  const fitting = images.filter((image) => !image.width || image.width >= needed);
  return (fitting.length ? fitting[fitting.length - 1] : images[0]).url ?? null;
}

export function artistNames(artists) {
  return (artists ?? []).map((artist) => artist.name).join(', ');
}

// Des span et pas des boutons : ces liens vivent souvent dans une carte qui est elle-même un bouton.
export function artistLinks(artists, onArtist) {
  const nodes = [];
  for (const artist of artists ?? []) {
    if (nodes.length) nodes.push(document.createTextNode(', '));
    const id = artist.id ?? (typeof artist.uri === 'string' ? artist.uri.split(':')[2] : null);
    if (!id) {
      nodes.push(el('span', { text: artist.name ?? '' }));
      continue;
    }
    const go = (event) => {
      event.stopPropagation();
      event.preventDefault();
      onArtist(id);
    };
    nodes.push(el('span', {
      class: 'link artist-link',
      text: artist.name ?? '',
      attrs: { role: 'link', tabindex: '0' },
      on: { click: go, dblclick: (event) => event.stopPropagation(), keydown: (event) => { if (event.key === 'Enter') go(event); } },
    }));
  }
  return nodes;
}

const FUSE_MS = 640;
const FUSE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const FUSE_BLUR = 'blur(18px)';
const FLIP_HALF_MS = 300;
const FLIP_BLUR = 'blur(9px)';
const flipEdge = (turn) => `perspective(900px) rotateY(${90 * turn}deg) scale(0.94)`;
const FLIP_FLAT = 'perspective(900px) rotateY(0deg) scale(1)';
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// `flip` : true retourne le nœud entier, un sélecteur ne retourne que cet élément et fond le reste.
function fuseParts(node, flip) {
  if (flip === true) return { flipped: node, faded: [] };
  const flipped = typeof flip === 'string' ? node.querySelector(flip) : null;
  if (!flipped) return { flipped: null, faded: [node] };
  return { flipped, faded: [...node.children].filter((child) => child !== flipped) };
}

function fuseOut(node, flip, turn) {
  const { flipped, faded } = fuseParts(node, flip);
  const animations = faded.map((part) => part.animate([{ opacity: 1, filter: 'blur(0)', transform: 'none' }, { opacity: 0, filter: FUSE_BLUR, transform: 'scale(1.05)' }], { duration: flipped ? FLIP_HALF_MS : FUSE_MS, easing: FUSE_EASING, fill: 'forwards' }));
  // La tranche à 90° est invisible : l'ancienne face disparaît exactement quand la nouvelle apparaît.
  if (flipped) animations.push(flipped.animate([{ transform: FLIP_FLAT, filter: 'blur(0)' }, { transform: flipEdge(turn), filter: FLIP_BLUR }], { duration: FLIP_HALF_MS, easing: 'cubic-bezier(0.5, 0, 0.9, 0.6)', fill: 'forwards' }));
  return animations;
}

function fuseIn(node, flip, turn) {
  const { flipped, faded } = fuseParts(node, flip);
  for (const part of faded) part.animate([{ opacity: 0, filter: FUSE_BLUR, transform: 'scale(0.96)' }, { opacity: 1, filter: 'blur(0)', transform: 'none' }], { duration: FUSE_MS, easing: FUSE_EASING });
  flipped?.animate([{ transform: flipEdge(-turn), filter: FLIP_BLUR }, { transform: FLIP_FLAT, filter: 'blur(0)' }], { duration: FLIP_HALF_MS, delay: FLIP_HALF_MS, easing: 'cubic-bezier(0.1, 0.4, 0.3, 1)', fill: 'backwards' });
}

// Remplace le contenu d'un conteneur `.fuse` : l'ancien se dissout dans le flou (ou se retourne) pendant que le nouveau arrive.
export function fuse(holder, next = null, { flip = null, reverse = false } = {}) {
  const turn = reverse ? -1 : 1;
  const previous = [...holder.children];
  if (next) holder.append(next);
  if (reducedMotion.matches || !previous.length) {
    for (const node of previous) node.remove();
    return;
  }
  for (const node of previous) {
    node.style.pointerEvents = 'none';
    Promise.allSettled(fuseOut(node, flip, turn).map((animation) => animation.finished)).then(() => node.remove());
  }
  if (next) fuseIn(next, flip, turn);
}

export function cover(images, size, className = 'cover') {
  const url = pickImage(images, size * window.devicePixelRatio);
  const frame = el('div', { class: className });
  if (url) {
    const image = el('img', { attrs: { src: url, alt: '', loading: 'lazy', decoding: 'async' } });
    image.addEventListener('load', () => image.classList.add('is-loaded'), { once: true });
    frame.append(image);
  }
  return frame;
}

// Pochette floutée à bas coût, sans filtre : WebKit ignore le flou des canvas. La pochette est réduite à quelques
// pixels, ce qui fait le flou, puis regrandie en doublant à chaque palier : chaque agrandissement lisse le précédent,
// si bien qu'il ne reste ni pavés ni bandes, et la dernière étape est dessinée près de la taille affichée.
const BLUR_SMALL = 8;
// Le CSS agrandit le canevas : une pochette réduite à 8 px n'a aucun détail que 960 px montreraient mieux que 256.
const BLUR_CANVAS = 256;
// Les bords d'une image très réduite tirent vers le vide : la pochette déborde un peu pour qu'ils restent pleins.
const BLUR_OVERSCAN = 1.35;

function scaled(source, size) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, size, size);
  return canvas;
}

export function blurredCover(url, { onReady = null, onError = null } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = BLUR_CANVAS;
  canvas.height = BLUR_CANVAS;
  const image = new Image();
  image.decoding = 'async';
  image.addEventListener('load', () => {
    let step = scaled(image, BLUR_SMALL);
    for (let size = BLUR_SMALL * 2; size < BLUR_CANVAS; size *= 2) step = scaled(step, size);
    const grow = canvas.getContext('2d');
    grow.imageSmoothingQuality = 'high';
    const side = BLUR_CANVAS * BLUR_OVERSCAN;
    const offset = (BLUR_CANVAS - side) / 2;
    grow.drawImage(step, offset, offset, side, side);
    onReady?.();
  }, { once: true });
  image.addEventListener('error', () => onError?.(), { once: true });
  image.src = url;
  return canvas;
}
