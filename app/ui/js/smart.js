// Playlists intelligentes : de vraies playlists Spotify, remplies selon des règles tirées des titres likés
// (index local, sans appel à Spotify pour le tri) et remises à jour une fois par jour.
import { put, post } from './api.js';
import { likedLibrary } from './liked-library.js';
import { request, send, log } from './bridge.js';
import { el } from './dom.js';
import { STYLES, stylesOf, fetchGenres } from './genres.js';
import { lastPlayed } from './history.js';
import { startBuild } from './building.js';

const STORE_KEY = 'smart-playlists';
const WRITE_BATCH = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const SYNC_AFTER_MS = 20 * 60 * 60 * 1000;
const SYNC_DELAY_MS = 45000;
const ID_PATTERN = /^[0-9A-Za-z]{22}$/;
const TRACK_URI_PATTERN = /^spotify:track:[0-9A-Za-z]{22}$/;
export const SMART_DESCRIPTION = 'Playlist intelligente SpotiRust, mise à jour chaque jour.';
export const FORGOTTEN_NAME = 'Titres oubliés';

export const LIMITS = [25, 50, 100, 250, 500];
export const ADDED_WITHIN = [
  { days: 0, label: 'Peu importe' },
  { days: 30, label: 'Le dernier mois' },
  { days: 90, label: 'Les 3 derniers mois' },
  { days: 365, label: 'La dernière année' },
];
export const ORDERS = [
  { id: 'added', label: 'Les plus récents d’abord' },
  { id: 'random', label: 'Au hasard, renouvelé chaque jour' },
];
// Titres oubliés : likés depuis plus de deux mois, sans écoute depuis trois mois.
const FORGOTTEN_LIKED_MS = 60 * DAY_MS;
const FORGOTTEN_QUIET_MS = 90 * DAY_MS;

export const forgottenRules = () => ({ forgotten: true, style: '', artist: '', yearFrom: 0, yearTo: 0, addedDays: 0, order: 'random', limit: 50 });

let definitions = [];
let loaded = null;

export function loadSmart() {
  loaded ??= request('store_get', { key: STORE_KEY }).then((stored) => {
    definitions = Array.isArray(stored) ? stored.filter((entry) => ID_PATTERN.test(entry?.id ?? '') && entry.rules) : [];
    return definitions;
  });
  return loaded;
}

const save = () => send('store_put', { key: STORE_KEY, value: definitions });
export const smartOf = (id) => definitions.find((entry) => entry.id === id) ?? null;

export function forgetSmart(id) {
  definitions = definitions.filter((entry) => entry.id !== id);
  save();
}

function shuffled(list) {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

const yearOf = (track) => Number.parseInt(track.album?.release_date?.slice(0, 4) ?? '', 10);
const addedOf = (track) => Date.parse(track.added_at ?? '') || 0;
const plain = (text) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

export function pick(tracks, rules, now = Date.now()) {
  const artist = plain(rules.artist ?? '').trim();
  const kept = tracks.filter((track) => {
    if (!TRACK_URI_PATTERN.test(track?.uri ?? '')) return false;
    if (rules.style && !stylesOf(track).has(rules.style)) return false;
    if (artist && !(track.artists ?? []).some((credit) => plain(credit?.name ?? '').includes(artist))) return false;
    const year = yearOf(track);
    if (rules.yearFrom && !(year >= rules.yearFrom)) return false;
    if (rules.yearTo && !(year <= rules.yearTo)) return false;
    if (rules.addedDays && now - addedOf(track) > rules.addedDays * DAY_MS) return false;
    if (rules.forgotten && (now - addedOf(track) < FORGOTTEN_LIKED_MS || now - lastPlayed(track) < FORGOTTEN_QUIET_MS)) return false;
    return true;
  });
  const ordered = rules.order === 'random' ? shuffled(kept) : kept.sort((first, second) => addedOf(second) - addedOf(first));
  return ordered.slice(0, rules.limit || 100).map((track) => track.uri);
}

async function likedTracks() {
  return (await likedLibrary()) ?? [];
}

// Un style demandé a besoin des styles de tous les artistes : ceux qui manquent sont lus avant le tri.
async function prepared(rules, step) {
  step('Lecture de tes titres likés');
  const tracks = await likedTracks();
  if (rules.style) {
    const artists = [...new Map(tracks.flatMap((track) => track.artists ?? []).map((artist) => [artist.id, artist])).values()];
    // Lots de 20 : la barre avance pendant la lecture des styles, l'étape la plus longue.
    for (let start = 0; start < artists.length; start += 20) {
      step('Lecture des styles', start, artists.length);
      await fetchGenres(artists.slice(start, start + 20), () => false);
    }
  }
  return tracks;
}

async function replaceItems(id, uris) {
  await put(`/v1/playlists/${id}/items`, { body: { uris: uris.slice(0, WRITE_BATCH) } });
  for (let start = WRITE_BATCH; start < uris.length; start += WRITE_BATCH) {
    await post(`/v1/playlists/${id}/items`, { body: { uris: uris.slice(start, start + WRITE_BATCH) } });
  }
}

export async function fillSmart(id, rules) {
  const build = startBuild(id);
  let uris;
  try {
    uris = pick(await prepared(rules, build.step), rules);
    build.step('Remplissage de la playlist', uris.length, uris.length);
    await replaceItems(id, uris);
  } finally {
    build.finish();
  }
  const entry = smartOf(id);
  if (entry) {
    entry.rules = rules;
    entry.syncedAt = Date.now();
  } else {
    definitions.push({ id, rules, syncedAt: Date.now() });
  }
  save();
  return uris.length;
}

// Une fois par jour au lancement ; une playlist supprimée entre-temps est oubliée.
export async function syncAllSmart() {
  await loadSmart();
  for (const entry of [...definitions]) {
    if (Date.now() - (entry.syncedAt ?? 0) < SYNC_AFTER_MS) continue;
    try {
      const count = await fillSmart(entry.id, entry.rules);
      log(`playlists intelligentes : une playlist remise à jour (${count} titres)`);
    } catch (error) {
      log(`playlists intelligentes : mise à jour refusée (${error.status ?? error.name})`);
      if (error.status === 404) forgetSmart(entry.id);
    }
  }
}

export function scheduleSmartSync() {
  setTimeout(() => syncAllSmart().catch((error) => log(`playlists intelligentes : ${error.message}`)), SYNC_DELAY_MS);
}

function select(label, options, value) {
  const node = el('select', { class: 'dialog-input dialog-select', attrs: { 'aria-label': label } }, options.map((option) => {
    const item = el('option', { text: option.label, attrs: { value: String(option.value) } });
    item.selected = String(option.value) === String(value);
    return item;
  }));
  return { node, field: el('label', { class: 'dialog-field' }, [el('span', { class: 'dialog-label', text: label }), node]) };
}

function input(label, value, attrs = {}) {
  const node = el('input', { class: 'dialog-input', attrs: { type: 'text', spellcheck: 'false', autocomplete: 'off', ...attrs } });
  node.value = value ?? '';
  return { node, field: el('label', { class: 'dialog-field' }, [el('span', { class: 'dialog-label', text: label }), node]) };
}

// Le formulaire des règles, posé dans une fenêtre de dialogue ; `read` en donne les valeurs au moment de valider.
export function rulesForm(rules) {
  const style = select('Style', [{ value: '', label: 'Tous les styles' }, ...STYLES.map((entry) => ({ value: entry.id, label: entry.label }))], rules.style);
  const artist = input('Artiste (facultatif)', rules.artist, { maxlength: '80', placeholder: 'Une partie du nom' });
  const yearFrom = input('Sortis à partir de', rules.yearFrom || '', { inputmode: 'numeric', maxlength: '4', placeholder: 'Année' });
  const yearTo = input('Jusqu’à', rules.yearTo || '', { inputmode: 'numeric', maxlength: '4', placeholder: 'Année' });
  const added = select('Likés pendant', ADDED_WITHIN.map((entry) => ({ value: entry.days, label: entry.label })), rules.addedDays);
  const order = select('Ordre', ORDERS.map((entry) => ({ value: entry.id, label: entry.label })), rules.order);
  const limit = select('Nombre de titres', LIMITS.map((count) => ({ value: count, label: `${count} titres` })), rules.limit);
  const years = el('div', { class: 'dialog-pair' }, [yearFrom.field, yearTo.field]);
  const node = el('div', { class: 'smart-form' }, [rules.forgotten ? null : style.field, rules.forgotten ? null : artist.field, rules.forgotten ? null : years, rules.forgotten ? null : added.field, order.field, limit.field]);
  const year = (field) => {
    const value = Number.parseInt(field.node.value, 10);
    return value >= 1900 && value <= 2100 ? value : 0;
  };
  return {
    node,
    read: () => ({
      forgotten: Boolean(rules.forgotten),
      style: STYLES.some((entry) => entry.id === style.node.value) ? style.node.value : '',
      artist: artist.node.value.trim().slice(0, 80),
      yearFrom: year(yearFrom),
      yearTo: year(yearTo),
      addedDays: Number(added.node.value) || 0,
      order: ORDERS.some((entry) => entry.id === order.node.value) ? order.node.value : 'added',
      limit: LIMITS.includes(Number(limit.node.value)) ? Number(limit.node.value) : 100,
    }),
  };
}
