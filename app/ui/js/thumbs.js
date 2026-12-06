import { log } from './bridge.js';
import { el, cover, pickImage } from './dom.js';
import { icon } from './icons.js';
import { readThumbStyle, readThumbImage, knownImages, LIKED_ID, EPISODES_ID } from './library.js';
import { mixKindOf } from './mixes.js';
import { hasMixArt, mixArtUrl } from './mix-art.js';
import { renderThumb, meshThumb, radarThumb, hashText, MESH_PALETTES, THUMB_SOURCE_SIZE } from './thumb-fx.js';

// Vignettes fabriquées pour les playlists que Spotify génère : l'API refuse leur détail, donc aussi leur image.
const SPOTIFY_OWNED_PREFIX = '37i9dQZ';
const DAYLIST_ID = '37i9dQZF1EP6YuccBxUcC1';
const RADAR_PATTERN = /radar/i;
const DAILY_MIX_PATTERN = /daily\s*mix\s*(\d)/i;
const LIKED_ICON_RATIO = 0.56;
const SMOOTH_STYLES = ['aura', 'original'];
const UPLOAD_SIZE = 640;
// Spotify refuse une pochette de plus de 256 Ko, mesurés sur le texte base64.
const UPLOAD_MAX_LENGTH = 250000;
const UPLOAD_QUALITIES = [0.92, 0.8, 0.65, 0.5];

const MORNING_FROM = 5;
const AFTERNOON_FROM = 12;
const EVENING_FROM = 18;
const NIGHT_FROM = 22;

const DAY_PALETTES = {
  morning: ['#f2c14e', '#ffe8b0', '#ff9f5a', '#e9a6a1'],
  afternoon: ['#ff7a59', '#f2c14e', '#4fb3bf', '#ffd9a0'],
  evening: ['#b5532f', '#ff7a59', '#1f6f78', '#1b2a4a'],
  night: ['#0f1830', '#2f5d8a', '#1b2a4a', '#4fb3bf'],
};

function dayPhase(hour) {
  if (hour >= NIGHT_FROM || hour < MORNING_FROM) return 'night';
  if (hour >= EVENING_FROM) return 'evening';
  return hour >= AFTERNOON_FROM ? 'afternoon' : 'morning';
}

function artwork(id, name) {
  if (id === DAYLIST_ID) {
    const phase = dayPhase(new Date().getHours());
    return meshThumb(`daylist ${phase}`, DAY_PALETTES[phase]);
  }
  if (RADAR_PATTERN.test(name ?? '')) return radarThumb();
  const colors = MESH_PALETTES[hashText(id) % MESH_PALETTES.length];
  return meshThumb(id, colors, { digit: DAILY_MIX_PATTERN.exec(name ?? '')?.[1] ?? null, ink: '#eef1ea' });
}

export const isSpotifyGenerated = (id) => typeof id === 'string' && id.startsWith(SPOTIFY_OWNED_PREFIX);

// La daylist est refaite à chaque appel : sa vignette suit le moment de la journée.
function generatedCover(id, name, className = 'cover') {
  const image = el('img', { class: 'is-loaded', attrs: { src: artwork(id, name), alt: '' } });
  return el('div', { class: `${className} is-generated` }, [image]);
}

function likedCover(size, className) {
  return el('div', { class: `${className} is-liked` }, [icon('heartFilled', Math.round(size * LIKED_ICON_RATIO))]);
}

function episodesCover(size, className) {
  return el('div', { class: `${className} is-episodes` }, [icon('podcast', Math.round(size * LIKED_ICON_RATIO))]);
}

const MIX_ART_PREFIX = 'mix-';
const MIX_ART_MAX = 640;

// Playlists maison et Rewind Machine : leur pochette dessinée, même avant création ou si Spotify a refusé l'envoi.
function mixArtKind(id) {
  if (id === 'rewind') return 'rewind';
  const kind = id?.startsWith(MIX_ART_PREFIX) ? id.slice(MIX_ART_PREFIX.length) : mixKindOf(id);
  return kind && hasMixArt(kind) ? kind : null;
}

function mixCover(kind, name, size, className) {
  const image = el('img', { class: 'is-loaded', attrs: { src: mixArtUrl(kind, name, Math.min(size * 2, MIX_ART_MAX)), alt: '' } });
  return el('div', { class: `${className} is-generated` }, [image]);
}

function originalCover({ id, name, images }, size, className) {
  const mixKind = mixArtKind(id);
  if (mixKind) return mixCover(mixKind, name, size, className);
  if (id === LIKED_ID) return likedCover(size, className);
  if (id === EPISODES_ID) return episodesCover(size, className);
  const usable = pickImage(images, size) ? images : knownImages(id);
  return usable ? cover(usable, size, className) : generatedCover(id ?? '', name, className);
}

// Les effets ne sont calculés que pour les vignettes qui entrent à l'écran.
const pendingEffects = new WeakMap();
const visibility = new IntersectionObserver((entries) => {
  for (const entry of entries.filter((candidate) => candidate.isIntersecting)) {
    visibility.unobserve(entry.target);
    pendingEffects.get(entry.target)?.();
    pendingEffects.delete(entry.target);
  }
}, { rootMargin: '200px' });

function effectCover(playlist, pref, className) {
  const smooth = SMOOTH_STYLES.includes(pref.style) ? ' is-smooth' : '';
  const frame = el('div', { class: `${className} is-processed${smooth}` });
  const source = sourceOf(playlist, pref);
  pendingEffects.set(frame, () => renderThumb(source, pref).then((address) => {
    frame.replaceChildren(el('img', { class: 'is-loaded', attrs: { src: address, alt: '' } }));
  }, (error) => log(`miniature : effet indisponible (${error.name})`)));
  visibility.observe(frame);
  return frame;
}

// `image` : l'image choisie dans le sélecteur, pas encore enregistrée ; sinon celle gardée pour la playlist.
const customImage = (playlist, pref) => (pref?.base === 'image' ? pref.image ?? readThumbImage(playlist.id) : null);

const sourceOf = (playlist, pref = null) => ({
  url: customImage(playlist, pref) ?? pickImage(playlist.images, THUMB_SOURCE_SIZE) ?? pickImage(knownImages(playlist.id), THUMB_SOURCE_SIZE),
  id: playlist.id ?? '',
});

function imageCover(url, className) {
  return el('div', { class: `${className} is-processed is-smooth` }, [el('img', { class: 'is-loaded', attrs: { src: url, alt: '' } })]);
}

function loadImage(address) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.addEventListener('load', () => resolve(image));
    image.addEventListener('error', () => reject(new Error('miniature illisible')));
    image.src = address;
  });
}

// La miniature telle qu'affichée, agrandie en JPEG base64 pour devenir la pochette de la playlist sur Spotify.
export async function coverUpload(playlist, pref) {
  const custom = pref.style === 'original' ? customImage(playlist, pref) : null;
  const image = await loadImage(custom ?? await renderThumb(sourceOf(playlist, pref), pref));
  const canvas = document.createElement('canvas');
  canvas.width = UPLOAD_SIZE;
  canvas.height = UPLOAD_SIZE;
  const context = canvas.getContext('2d');
  context.imageSmoothingEnabled = SMOOTH_STYLES.includes(pref.style);
  context.drawImage(image, 0, 0, UPLOAD_SIZE, UPLOAD_SIZE);
  for (const quality of UPLOAD_QUALITIES) {
    const encoded = canvas.toDataURL('image/jpeg', quality).split(',')[1];
    if (encoded.length <= UPLOAD_MAX_LENGTH) return encoded;
  }
  throw new Error('Miniature trop lourde pour Spotify.');
}

// Vignette d'une playlist selon un réglage donné ({ style, size, tint }, ou null pour l'originale).
export function styledCover(playlist, pref, size, className = 'cover') {
  const custom = customImage(playlist, pref);
  if (custom && pref.style === 'original') return imageCover(custom, className);
  if (!pref || (pref.style === 'original' && pref.base === 'cover') || (pref.base === 'image' && !custom)) return originalCover(playlist, size, className);
  return effectCover(playlist, pref, className);
}

// Vignette d'une playlist partout dans l'app : le choix de l'utilisateur, sinon la vraie image, sinon une vignette dessinée.
export const playlistCover = (playlist, size, className = 'cover') => styledCover(playlist, readThumbStyle(playlist.id), size, className);
