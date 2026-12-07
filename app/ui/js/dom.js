const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const UNDERSIZE_TOLERANCE = 0.8;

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
  const fitting = images.filter((image) => !image.width || image.width >= minimumSize * UNDERSIZE_TOLERANCE);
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

// Pochette floutée à bas coût : réduite puis agrandie par paliers par le navigateur. Un filtre CSS blur()
// sur un fond de la taille de la fenêtre alloue plusieurs textures de cette taille et les recalcule à chaque image.
// Agrandie d'un coup depuis trop peu de pixels, elle tourne aux pavés et aux bandes : d'où trois fois plus de détail
// et un agrandissement en deux temps.
const BLUR_SMALL = 24;
const BLUR_STEP = 64;
const BLUR_CANVAS = 192;
// Flou fait par le canvas quand il sait le faire, puis agrandi : un simple rétrécissement laisse des pavés visibles.
const BLUR_RADIUS = 14;
// Le flou assombrit les bords (il mélange avec le vide) : la pochette déborde un peu pour qu'ils restent pleins.
const BLUR_OVERSCAN = 1.35;

export function blurredCover(url, { onReady = null, onError = null } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = BLUR_CANVAS;
  canvas.height = BLUR_CANVAS;
  const image = new Image();
  image.decoding = 'async';
  image.addEventListener('load', () => {
    const small = document.createElement('canvas');
    small.width = BLUR_SMALL;
    small.height = BLUR_SMALL;
    const shrink = small.getContext('2d');
    shrink.imageSmoothingQuality = 'high';
    shrink.drawImage(image, 0, 0, BLUR_SMALL, BLUR_SMALL);
    const step = document.createElement('canvas');
    step.width = BLUR_STEP;
    step.height = BLUR_STEP;
    const middle = step.getContext('2d');
    middle.imageSmoothingQuality = 'high';
    middle.drawImage(small, 0, 0, BLUR_STEP, BLUR_STEP);
    const grow = canvas.getContext('2d');
    grow.imageSmoothingQuality = 'high';
    const side = BLUR_CANVAS * BLUR_OVERSCAN;
    const offset = (BLUR_CANVAS - side) / 2;
    if ('filter' in grow) grow.filter = `blur(${BLUR_RADIUS}px)`;
    grow.drawImage(step, offset, offset, side, side);
    onReady?.();
  }, { once: true });
  image.addEventListener('error', () => onError?.(), { once: true });
  image.src = url;
  return canvas;
}
