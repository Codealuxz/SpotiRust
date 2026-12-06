import { iconPaths } from './icons.js';

// Pochettes des playlists maison, dessinées sur une grille de 640 : la même image sert dans l'app et sur Spotify.
// Le jour affiché vient du nom de la playlist (« Découvertes du mardi », « Nouveautés du 6 décembre »).
const GRID = 640;
const FONT = '-apple-system, "Segoe UI", system-ui, sans-serif';
const TEXT_MAX = 540;
const STARS = 46;

const DISCOVER = { back: '#14110d', accent: '#f5b841', ink: '#f3efe6', dim: '#4a3e2e' };
const RELEASES = { back: '#0e1a26', paper: '#eef1ea', accent: '#ff7a59', ink: '#0e1a26', dim: '#5d6b78' };
const REWIND = { back: '#1b1916', shell: '#e8e2d6', accent: '#ff6b4a', ink: '#1b1916', tape: '#3a342d' };

const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const dayOf = (name) => /\bdu\s+(.+)$/i.exec(name ?? '')?.[1]?.trim() ?? '';

function seeded(text) {
  let state = 2166136261;
  for (const char of text) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  return () => {
    state = Math.imul(state ^ (state >>> 15), 2246822507) ^ Math.imul(state ^ (state >>> 13), 3266489909);
    return ((state >>> 0) % 10000) / 10000;
  };
}

// Texte réduit jusqu'à tenir dans la largeur donnée.
function fitText(context, text, weight, size, width) {
  let fontSize = size;
  context.font = `${weight} ${fontSize}px ${FONT}`;
  while (fontSize > 20 && context.measureText(text).width > width) {
    fontSize -= 4;
    context.font = `${weight} ${fontSize}px ${FONT}`;
  }
}

function spaced(context, text, x, y, gap) {
  let cursor = x;
  for (const char of text) {
    context.fillText(char, cursor, y);
    cursor += context.measureText(char).width + gap;
  }
}

function drawDiscover(context, name) {
  const day = capitalize(dayOf(name) || 'du jour');
  const random = seeded(day);
  context.fillStyle = DISCOVER.back;
  context.fillRect(0, 0, GRID, GRID);
  // Ciel de points carrés, différent chaque jour, tenu hors de la zone du texte.
  for (let index = 0; index < STARS; index++) {
    const size = 4 + Math.round(random() * 3) * 3;
    const x = 40 + random() * 560;
    const y = 40 + random() * 380;
    context.fillStyle = random() > 0.8 ? DISCOVER.accent : DISCOVER.dim;
    context.fillRect(Math.round(x), Math.round(y), size, size);
  }
  context.save();
  context.translate(300, 70);
  context.scale(11, 11);
  context.fillStyle = DISCOVER.accent;
  for (const path of iconPaths('sparkle')) context.fill(new Path2D(path));
  context.restore();
  context.textAlign = 'left';
  context.fillStyle = DISCOVER.accent;
  context.font = `700 28px ${FONT}`;
  spaced(context, 'DÉCOUVERTES', 50, 452, 5);
  context.fillStyle = DISCOVER.ink;
  fitText(context, day, 800, 128, TEXT_MAX);
  context.fillText(day, 46, 572);
}

function drawReleases(context, name) {
  const [number = '', ...rest] = dayOf(name).split(/\s+/);
  const month = rest.join(' ');
  context.fillStyle = RELEASES.back;
  context.fillRect(0, 0, GRID, GRID);
  // Feuille d'éphéméride : bandeau, anneaux, puis le jour en grand.
  context.fillStyle = RELEASES.dim;
  context.beginPath();
  context.roundRect(142, 86, 380, 400, 30);
  context.fill();
  context.fillStyle = RELEASES.paper;
  context.beginPath();
  context.roundRect(130, 70, 380, 400, 30);
  context.fill();
  context.fillStyle = RELEASES.accent;
  context.beginPath();
  context.roundRect(130, 70, 380, 96, [30, 30, 0, 0]);
  context.fill();
  context.fillStyle = RELEASES.back;
  for (const x of [210, 430]) {
    context.beginPath();
    context.arc(x, 100, 14, 0, Math.PI * 2);
    context.fill();
  }
  context.fillStyle = RELEASES.paper;
  context.textAlign = 'center';
  context.font = `700 34px ${FONT}`;
  context.fillText(month ? capitalize(month) : 'Cette semaine', 320, 150);
  context.fillStyle = RELEASES.ink;
  fitText(context, number || 'Nouv.', 800, 210, 320);
  context.fillText(number || 'Nouv.', 320, 400);
  context.fillStyle = RELEASES.paper;
  context.font = `700 30px ${FONT}`;
  const label = 'NOUVEAUTÉS';
  const gap = 6;
  const width = [...label].reduce((sum, char) => sum + context.measureText(char).width + gap, -gap);
  context.textAlign = 'left';
  spaced(context, label, 320 - width / 2, 572, gap);
}

function reel(context, x, y, turn) {
  context.fillStyle = REWIND.shell;
  context.beginPath();
  context.arc(x, y, 40, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = REWIND.ink;
  context.beginPath();
  context.arc(x, y, 13, 0, Math.PI * 2);
  context.fill();
  for (let tooth = 0; tooth < 6; tooth++) {
    const angle = turn + (tooth * Math.PI) / 3;
    context.save();
    context.translate(x + Math.cos(angle) * 26, y + Math.sin(angle) * 26);
    context.rotate(angle);
    context.fillRect(-6, -4, 12, 8);
    context.restore();
  }
}

function drawRewind(context) {
  context.fillStyle = REWIND.back;
  context.fillRect(0, 0, GRID, GRID);
  // Cassette : coque, étiquette, fenêtre de bande et ses deux bobines.
  context.fillStyle = REWIND.shell;
  context.beginPath();
  context.roundRect(70, 110, 500, 320, 30);
  context.fill();
  context.fillStyle = REWIND.accent;
  context.beginPath();
  context.roundRect(106, 142, 428, 86, 14);
  context.fill();
  context.fillStyle = REWIND.ink;
  context.textAlign = 'left';
  context.font = `800 40px ${FONT}`;
  const label = 'REWIND';
  const gap = 8;
  const width = [...label].reduce((sum, char) => sum + context.measureText(char).width + gap, -gap);
  spaced(context, label, 320 - width / 2, 200, gap);
  context.fillStyle = REWIND.tape;
  context.beginPath();
  context.roundRect(160, 256, 320, 120, 60);
  context.fill();
  context.fillStyle = REWIND.ink;
  context.fillRect(240, 352, 160, 10);
  reel(context, 240, 316, 0.3);
  reel(context, 400, 316, 0.9);
  context.fillStyle = REWIND.tape;
  for (const x of [190, 450]) {
    context.beginPath();
    context.arc(x, 404, 9, 0, Math.PI * 2);
    context.fill();
  }
  // Double flèche de retour en arrière.
  context.fillStyle = REWIND.accent;
  for (const tip of [236, 320]) {
    context.beginPath();
    context.moveTo(tip, 528);
    context.lineTo(tip + 84, 480);
    context.lineTo(tip + 84, 576);
    context.closePath();
    context.fill();
  }
}

const DRAWERS = { discover: drawDiscover, releases: drawReleases, rewind: drawRewind };
export const hasMixArt = (kind) => kind in DRAWERS;

export function mixArtCanvas(kind, name, size) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  context.scale(size / GRID, size / GRID);
  DRAWERS[kind](context, name);
  return canvas;
}

const drawn = new Map();
const DRAWN_MAX = 12;

// Image prête pour une balise <img>, gardée en mémoire par nom : le jour change, l'image aussi.
export function mixArtUrl(kind, name, size) {
  const key = `${kind} ${name} ${size}`;
  if (!drawn.has(key)) {
    if (drawn.size >= DRAWN_MAX) drawn.delete(drawn.keys().next().value);
    drawn.set(key, mixArtCanvas(kind, name, size).toDataURL('image/png'));
  }
  return drawn.get(key);
}
