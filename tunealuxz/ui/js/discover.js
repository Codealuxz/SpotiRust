import { get } from './api.js';
import { log } from './bridge.js';
import { pinPlaylist, playlistIdFromUri, readPinned, renamePinned } from './library.js';

// L'API ne liste pas les playlists que Spotify génère (Radar des sorties, Daily Mix, radios…), mais elle
// les cite comme contexte des titres écoutés récemment : c'est là qu'on les retrouve, sans lien à coller.
const HISTORY_PATH = '/v1/me/player/recently-played';
const HISTORY_LIMIT = 50;
const SPOTIFY_OWNED_PREFIX = '37i9dQZ';
// La daylist porte le même identifiant pour tous les comptes.
const KNOWN = [{ id: '37i9dQZF1EP6YuccBxUcC1', name: 'daylist' }];
const SEEN_STORAGE_KEY = 'spotirust.autoPins';
const SEEN_LIMIT = 200;
const ID_PATTERN = /^[A-Za-z0-9]{22}$/;

function readSeen() {
  try {
    const stored = JSON.parse(localStorage.getItem(SEEN_STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === 'string' && ID_PATTERN.test(id)).slice(-SEEN_LIMIT) : []);
  } catch {
    return new Set();
  }
}

function writeSeen(seen) {
  try {
    localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify([...seen].slice(-SEEN_LIMIT)));
  } catch (error) {
    log(`découverte : mémoire non enregistrée (${error.name})`);
  }
}

async function historyIds() {
  const page = await get(HISTORY_PATH, { limit: HISTORY_LIMIT });
  const ids = (page?.items ?? []).map((entry) => playlistIdFromUri(entry?.context?.uri));
  return [...new Set(ids.filter((id) => id?.startsWith(SPOTIFY_OWNED_PREFIX)))];
}

// Épingle les playlists Spotify repérées, une seule fois chacune : une épingle retirée à la main ne revient pas.
export async function discoverSpotifyPlaylists(libraryIds = []) {
  const seen = readSeen();
  const skip = new Set([...libraryIds, ...readPinned().map((pin) => pin.id)]);
  let found = [];
  try {
    found = await historyIds();
  } catch (error) {
    log(`découverte : historique illisible (${error.status ?? error.name})`);
  }
  const candidates = [...KNOWN, ...found.map((id) => ({ id, name: null }))];
  let added = 0;
  for (const { id, name } of candidates) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (skip.has(id)) continue;
    try {
      pinPlaylist(id);
      if (name) renamePinned(id, name);
      added += 1;
    } catch (error) {
      log(`découverte : épingle refusée (${error.name})`);
      break;
    }
  }
  writeSeen(seen);
  log(`découverte : ${found.length} playlists Spotify dans l’historique, ${added} épinglées`);
  return added;
}
