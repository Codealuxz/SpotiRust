// Miniatures rendues en canvas 2D : fonds flous à grain, trame ordonnée, mosaïque, points et lignes de simili.
// Le résultat est une image en mémoire, calculée une fois par (source, réglages) ; rien n'est écrit sur disque ni envoyé.
const SOURCE_SIZE = 64;
const OUTPUT_SIZE = 192;
// Chaque source garde un canevas de 192 px (≈ 150 Ko) : 300 entrées pesaient une quarantaine de Mo.
const MAX_CACHED = 120;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const BAYER_SIDE = 4;
const LUMA = [0.2126, 0.7152, 0.0722];
const WHITE = 255;
const DOT_FILL = 0.95;
const LINE_FILL = 0.9;
const GRAIN = 20;
const SOFT_GRAIN = 10;
const BLOB_COUNT = 6;
const BLOB_RADIUS = [0.42, 0.85];
const TRANSPARENT_SUFFIX = '00';
const AURA_MIDDLE_SIZE = 32;
const AURA_SATURATION = 1.35;
// Nombre de cellules par côté pour chaque cran du réglage « taille du motif », du plus fin au plus gros.
const GRIDS = {
  dither: [64, 48, 32, 24, 16],
  pixel: [32, 24, 16, 12, 8],
  dots: [32, 24, 16, 12, 8],
  lines: [32, 24, 16, 12, 8],
  aura: [10, 8, 6, 4, 3],
};
const DUOTONES = [
  { label: 'Vert acide', ink: '#14171a', tint: '#c6f04d' },
  { label: 'Corail', ink: '#1d1418', tint: '#ff7a59' },
  { label: 'Moutarde sur marine', ink: '#1b2a4a', tint: '#f2c14e' },
  { label: 'Bleu canard', ink: '#10262b', tint: '#4fb3bf' },
  { label: 'Papier', ink: '#14171a', tint: '#eef1ea' },
  { label: 'Rose sur bordeaux', ink: '#3a1d24', tint: '#e9a6a1' },
  { label: 'Encre sur papier', ink: '#eef1ea', tint: '#14171a' },
  { label: 'Marine sur corail', ink: '#ff7a59', tint: '#1b2a4a' },
];
const SOURCE_INK = '#14171a';

export const THUMB_STYLES = ['original', ...Object.keys(GRIDS)];
export const THUMB_TINTS = [...DUOTONES.map((duotone) => duotone.tint), null];
export const THUMB_TINT_LABELS = [...DUOTONES.map((duotone) => duotone.label), 'Couleurs de la pochette'];
const THUMB_TINT_INKS = [...DUOTONES.map((duotone) => duotone.ink), SOURCE_INK];
export const THUMB_SIZES = GRIDS.pixel.length;
export const THUMB_SOURCE_SIZE = SOURCE_SIZE;
export const THUMB_BASES = ['cover', 'noise', 'image'];
export const THUMB_SEED_MAX = 99999;
const NOISE_OCTAVES = 3;
const NOISE_CELLS = 2.2;
const NOISE_WARP = 0.9;
const NOISE_CONTRAST = 1.7;
// Fonds flous : quatre couleurs par jeu, sans violet. La première sert de base.
export const MESH_PALETTES = [
  ['#1f6f78', '#c6f04d', '#4fb3bf', '#0d2a30'],
  ['#b5532f', '#f2c14e', '#ff7a59', '#3a1d24'],
  ['#2f5d8a', '#4fb3bf', '#eef1ea', '#1b2a4a'],
  ['#3f7d4e', '#f2c14e', '#c6f04d', '#12352b'],
  ['#ff7a59', '#e9a6a1', '#f2c14e', '#b5532f'],
  ['#1b2a4a', '#ff7a59', '#2f5d8a', '#0f1830'],
  ['#e9a6a1', '#ff7a59', '#eef1ea', '#b5532f'],
  ['#12352b', '#4fb3bf', '#3f7d4e', '#f2c14e'],
];

const sources = new Map();
const results = new Map();
const drawings = new Map();

// Fenêtre masquée : les miniatures déjà affichées gardent leur image, le reste sera recalculé à la demande.
export function dropThumbCaches() {
  for (const cache of [sources, results, drawings]) cache.clear();
}

function remember(cache, key, value) {
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
  cache.set(key, value);
  return value;
}

function canvasOf(side) {
  const canvas = document.createElement('canvas');
  canvas.width = side;
  canvas.height = side;
  return canvas;
}

export function hashText(text) {
  let value = 0;
  for (const character of text) value = (value * 31 + character.codePointAt(0)) % 100003;
  return value;
}

// Tirage reproductible : la même playlist garde le même fond d'une session à l'autre.
function randomOf(seed) {
  let state = (seed + 0x9e3779b9) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function drawMesh(context, side, seed, colors) {
  const random = randomOf(seed);
  context.fillStyle = colors[0];
  context.fillRect(0, 0, side, side);
  for (let index = 0; index < BLOB_COUNT; index++) {
    const color = colors[1 + (index % (colors.length - 1))];
    const x = random() * side;
    const y = random() * side;
    const radius = side * (BLOB_RADIUS[0] + random() * (BLOB_RADIUS[1] - BLOB_RADIUS[0]));
    const blob = context.createRadialGradient(x, y, 0, x, y, radius);
    blob.addColorStop(0, color);
    blob.addColorStop(1, color + TRANSPARENT_SUFFIX);
    context.fillStyle = blob;
    context.fillRect(0, 0, side, side);
  }
}

function addGrain(context, side, seed, amount) {
  const random = randomOf(seed + 1);
  const image = context.getImageData(0, 0, side, side);
  const { data } = image;
  for (let offset = 0; offset < data.length; offset += 4) {
    const shift = (random() - 0.5) * 2 * amount;
    data[offset] += shift;
    data[offset + 1] += shift;
    data[offset + 2] += shift;
  }
  context.putImageData(image, 0, 0);
}

function meshSource(seed) {
  const canvas = canvasOf(SOURCE_SIZE);
  drawMesh(canvas.getContext('2d'), SOURCE_SIZE, seed, MESH_PALETTES[seed % MESH_PALETTES.length]);
  return canvas;
}

const channelsOf = (hex) => [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
const smooth = (value) => value * value * value * (value * (value * 6 - 15) + 10);

// Bruit de Perlin : un gradient tiré au sort à chaque nœud de la grille, lissé entre les nœuds.
function perlin(seed) {
  const gradient = (x, y) => {
    const angle = randomOf(seed + x * 374761 + y * 668265)() * Math.PI * 2;
    return [Math.cos(angle), Math.sin(angle)];
  };
  const known = new Map();
  const at = (x, y) => {
    const key = x * 4096 + y;
    if (!known.has(key)) known.set(key, gradient(x, y));
    return known.get(key);
  };
  return (x, y) => {
    const [left, top] = [Math.floor(x), Math.floor(y)];
    const [dx, dy] = [x - left, y - top];
    const dot = (cornerX, cornerY) => {
      const [gx, gy] = at(left + cornerX, top + cornerY);
      return gx * (dx - cornerX) + gy * (dy - cornerY);
    };
    const [sx, sy] = [smooth(dx), smooth(dy)];
    const upper = dot(0, 0) + (dot(1, 0) - dot(0, 0)) * sx;
    const lower = dot(0, 1) + (dot(1, 1) - dot(0, 1)) * sx;
    return upper + (lower - upper) * sy;
  };
}

// Fond tiré au hasard : plusieurs octaves de bruit, déformées par un second bruit, puis colorées par un jeu de quatre couleurs.
function noiseSource(seed) {
  const canvas = canvasOf(SOURCE_SIZE);
  const context = canvas.getContext('2d');
  const image = context.createImageData(SOURCE_SIZE, SOURCE_SIZE);
  const colors = MESH_PALETTES[seed % MESH_PALETTES.length].map(channelsOf);
  const [shape, warp] = [perlin(seed), perlin(seed + 7919)];
  const layered = (x, y) => {
    let [total, weight, scale] = [0, 0, 1];
    for (let octave = 0; octave < NOISE_OCTAVES; octave++) {
      total += shape(x * scale, y * scale) / scale;
      weight += 1 / scale;
      scale *= 2;
    }
    return total / weight;
  };
  for (let y = 0; y < SOURCE_SIZE; y++) {
    for (let x = 0; x < SOURCE_SIZE; x++) {
      const [u, v] = [(x / SOURCE_SIZE) * NOISE_CELLS, (y / SOURCE_SIZE) * NOISE_CELLS];
      const value = layered(u + warp(u, v) * NOISE_WARP, v + warp(u + 5.2, v + 1.3) * NOISE_WARP);
      const place = Math.min(0.999, Math.max(0, 0.5 + value * NOISE_CONTRAST)) * (colors.length - 1);
      const [from, to] = [colors[Math.floor(place)], colors[Math.floor(place) + 1]];
      const mix = smooth(place - Math.floor(place));
      const offset = (y * SOURCE_SIZE + x) * 4;
      for (let channel = 0; channel < 3; channel++) image.data[offset + channel] = from[channel] + (to[channel] - from[channel]) * mix;
      image.data[offset + 3] = WHITE;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

const DIGIT_SIZE = 0.62;
const DIGIT_BASELINE = 0.71;

// Fond flou à grain, avec un chiffre facultatif par-dessus (Daily Mix).
export function meshThumb(key, colors, { digit = null, ink = '#14171a' } = {}) {
  const cacheKey = `mesh ${key} ${colors.join('')} ${digit}`;
  const known = drawings.get(cacheKey);
  if (known) return known;
  const seed = hashText(key);
  const canvas = canvasOf(OUTPUT_SIZE);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  drawMesh(context, OUTPUT_SIZE, seed, colors);
  addGrain(context, OUTPUT_SIZE, seed, GRAIN);
  if (digit) {
    context.fillStyle = ink;
    context.font = `800 ${OUTPUT_SIZE * DIGIT_SIZE}px ui-rounded, -apple-system, sans-serif`;
    context.textAlign = 'center';
    context.fillText(digit, OUTPUT_SIZE / 2, OUTPUT_SIZE * DIGIT_BASELINE);
  }
  return remember(drawings, cacheKey, canvas.toDataURL('image/png'));
}

const RADAR_GRID = 48;
const RADAR_RINGS = 4.5;
const RADAR_SWEEP_FROM = -Math.PI / 3;
const RADAR_BACK = '#0d2a22';
const RADAR_INK = '#c6f04d';
const RADAR_ECHO = { x: 0.68, y: 0.63, radius: 0.045, color: '#eef1ea' };

// Écran de radar en trame : anneaux et balayage rendus par seuil ordonné, comme le style « Trame ».
export function radarThumb() {
  const known = drawings.get('radar');
  if (known) return known;
  const canvas = canvasOf(OUTPUT_SIZE);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const step = OUTPUT_SIZE / RADAR_GRID;
  const half = RADAR_GRID / 2;
  context.fillStyle = RADAR_BACK;
  context.fillRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
  context.fillStyle = RADAR_INK;
  for (let y = 0; y < RADAR_GRID; y++) {
    for (let x = 0; x < RADAR_GRID; x++) {
      const dx = x + 0.5 - half;
      const dy = y + 0.5 - half;
      const distance = Math.hypot(dx, dy) / half;
      const turn = ((RADAR_SWEEP_FROM - Math.atan2(dy, dx)) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
      const trail = (1 - turn / (Math.PI * 2)) ** 4;
      const rings = 0.5 + 0.5 * Math.cos(distance * Math.PI * 2 * RADAR_RINGS);
      const level = distance > 1 ? 0.06 : rings ** 4 * 0.5 + trail * 0.6;
      const threshold = (BAYER[(y % BAYER_SIDE) * BAYER_SIDE + (x % BAYER_SIDE)] + 0.5) / BAYER.length;
      if (level > threshold) context.fillRect(x * step, y * step, step, step);
    }
  }
  context.fillStyle = RADAR_ECHO.color;
  context.beginPath();
  context.arc(OUTPUT_SIZE * RADAR_ECHO.x, OUTPUT_SIZE * RADAR_ECHO.y, OUTPUT_SIZE * RADAR_ECHO.radius, 0, Math.PI * 2);
  context.fill();
  addGrain(context, OUTPUT_SIZE, 1, SOFT_GRAIN);
  return remember(drawings, 'radar', canvas.toDataURL('image/png'));
}

// Les pochettes viennent d'un autre domaine : sans en-têtes CORS, la lecture des pixels est refusée et la promesse échoue.
function loadSource(url) {
  const known = sources.get(url);
  if (known) return known;
  return remember(sources, url, new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.decoding = 'async';
    image.addEventListener('error', () => reject(new Error('image refusée')));
    image.addEventListener('load', () => {
      const canvas = canvasOf(SOURCE_SIZE);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(image, 0, 0, SOURCE_SIZE, SOURCE_SIZE);
      try {
        context.getImageData(0, 0, 1, 1);
        resolve(canvas);
      } catch (error) {
        reject(error);
      }
    });
    image.src = url;
  }));
}

function cellsOf(source, grid) {
  const canvas = canvasOf(grid);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(source, 0, 0, grid, grid);
  return context.getImageData(0, 0, grid, grid).data;
}

const luminance = (data, offset) => (data[offset] * LUMA[0] + data[offset + 1] * LUMA[1] + data[offset + 2] * LUMA[2]) / WHITE;

// Couleur de la cellule poussée à pleine intensité : c'est la taille du motif qui porte la lumière, pas sa teinte.
function vivid(data, offset) {
  const peak = Math.max(data[offset], data[offset + 1], data[offset + 2], 1);
  const gain = WHITE / peak;
  return `rgb(${Math.round(data[offset] * gain)}, ${Math.round(data[offset + 1] * gain)}, ${Math.round(data[offset + 2] * gain)})`;
}

const PAINTERS = {
  pixel(context, data, offset, x, y, step) {
    context.fillStyle = `rgb(${data[offset]}, ${data[offset + 1]}, ${data[offset + 2]})`;
    context.fillRect(Math.floor(x * step), Math.floor(y * step), Math.ceil(step), Math.ceil(step));
  },
  dither(context, data, offset, x, y, step, fromSource) {
    const threshold = (BAYER[(y % BAYER_SIDE) * BAYER_SIDE + (x % BAYER_SIDE)] + 0.5) / BAYER.length;
    if (fromSource) {
      const channel = (index) => (data[offset + index] / WHITE > threshold ? WHITE : 0);
      context.fillStyle = `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
    } else if (luminance(data, offset) <= threshold) {
      return;
    }
    context.fillRect(Math.floor(x * step), Math.floor(y * step), Math.ceil(step), Math.ceil(step));
  },
  dots(context, data, offset, x, y, step, fromSource) {
    if (fromSource) context.fillStyle = vivid(data, offset);
    const radius = (step / 2) * Math.sqrt(luminance(data, offset)) * DOT_FILL;
    context.beginPath();
    context.arc((x + 0.5) * step, (y + 0.5) * step, radius, 0, Math.PI * 2);
    context.fill();
  },
  lines(context, data, offset, x, y, step, fromSource) {
    if (fromSource) context.fillStyle = vivid(data, offset);
    const height = step * luminance(data, offset) * LINE_FILL;
    context.fillRect(Math.floor(x * step), (y + 0.5) * step - height / 2, Math.ceil(step), height);
  },
};

// Pochette réduite à quelques taches de couleur puis agrandie en douceur, avec du grain.
function paintAura(source, grid, seed) {
  const small = canvasOf(grid);
  small.getContext('2d').drawImage(source, 0, 0, grid, grid);
  const middle = canvasOf(AURA_MIDDLE_SIZE);
  const middleContext = middle.getContext('2d');
  middleContext.imageSmoothingQuality = 'high';
  middleContext.drawImage(small, 0, 0, AURA_MIDDLE_SIZE, AURA_MIDDLE_SIZE);
  const canvas = canvasOf(OUTPUT_SIZE);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.imageSmoothingQuality = 'high';
  context.drawImage(middle, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
  const image = context.getImageData(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
  const { data } = image;
  for (let offset = 0; offset < data.length; offset += 4) {
    const grey = luminance(data, offset) * WHITE;
    for (let index = 0; index < 3; index++) data[offset + index] = grey + (data[offset + index] - grey) * AURA_SATURATION;
  }
  context.putImageData(image, 0, 0);
  addGrain(context, OUTPUT_SIZE, seed, GRAIN);
  return canvas.toDataURL('image/png');
}

// Le fond tel quel, agrandi en douceur : un bruit n'a pas de pixels à garder nets.
function paintPlain(source, seed) {
  const canvas = canvasOf(OUTPUT_SIZE);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
  addGrain(context, OUTPUT_SIZE, seed, SOFT_GRAIN);
  return canvas.toDataURL('image/png');
}

function paint(source, { style, size, tint }, seed) {
  if (style === 'original') return paintPlain(source, seed);
  const grid = GRIDS[style][size - 1];
  if (style === 'aura') return paintAura(source, grid, seed);
  const fromSource = THUMB_TINTS[tint] === null;
  const data = cellsOf(source, grid);
  const canvas = canvasOf(OUTPUT_SIZE);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.fillStyle = THUMB_TINT_INKS[tint];
  context.fillRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
  context.fillStyle = THUMB_TINTS[tint] ?? THUMB_TINT_INKS[tint];
  const step = OUTPUT_SIZE / grid;
  for (let y = 0; y < grid; y++) {
    for (let x = 0; x < grid; x++) PAINTERS[style](context, data, (y * grid + x) * 4, x, y, step, fromSource);
  }
  addGrain(context, OUTPUT_SIZE, seed, SOFT_GRAIN);
  return canvas.toDataURL('image/png');
}

// Renvoie l'adresse (data:) de la miniature traitée. Sans pochette lisible (absente, refusée, pixels protégés),
// l'effet s'applique à un fond flou tiré de l'identifiant.
export function renderThumb({ url, id }, pref) {
  const noise = pref.base === 'noise';
  const key = `${noise ? `bruit ${id} ${pref.seed}` : url ?? id} ${pref.style} ${pref.size} ${pref.tint}`;
  const known = results.get(key);
  if (known) return known;
  const seed = hashText(id ?? url) + (noise ? pref.seed : 0);
  if (noise) return remember(results, key, Promise.resolve().then(() => paint(noiseSource(seed), pref, seed)));
  const source = url
    ? loadSource(url).catch(() => {
      sources.delete(url);
      return meshSource(seed);
    })
    : Promise.resolve(meshSource(seed));
  return remember(results, key, source.then((canvas) => paint(canvas, pref, seed)));
}
