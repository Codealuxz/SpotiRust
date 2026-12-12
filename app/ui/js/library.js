import { get, getFast, clearCache } from './api.js';
import { log, request, send } from './bridge.js';
import { THUMB_STYLES, THUMB_TINTS, THUMB_SIZES, THUMB_BASES, THUMB_SEED_MAX } from './thumb-fx.js';

const PLAYLIST_PAGE = 50;
const MAX_PLAYLISTS = 300;
const TOP_ARTISTS_LIMIT = 10;
const TOP_ARTISTS_RANGE = 'short_term';
const TOP_TRACKS_LIMIT = 50;
const TOP_TRACKS_RANGE = 'medium_term';
const DENIED_STATUSES = [403, 404];
const PINNED_STORAGE_KEY = 'spotirust.pinned';
const PINNED_DEFAULT_NAME = 'Playlist Spotify';
const MAX_PINNED = 24;
const MAX_PINNED_NAME = 200;
const SIDEBAR_PINS_STORAGE_KEY = 'spotirust.sidebarPins';
const MAX_SIDEBAR_PINS = 40;
const FOLDERS_STORAGE_KEY = 'spotirust.folders';
const MAX_FOLDERS = 40;
const MAX_FOLDER_NAME = 80;
const MAX_FOLDER_ITEMS = 300;
const FOLDER_ID_PATTERN = /^f[0-9a-f]{12}$/;
const FOLDER_ID_LENGTH = 12;
const LIKED_PIN_STORAGE_KEY = 'spotirust.likedPin';
const LIKED_UNPINNED = '0';
const LIKED_PINNED = '1';
const THUMBS_STORAGE_KEY = 'spotirust.thumbStyles';
const MAX_THUMB_STYLES = 300;
const SORT_STORAGE_KEY = 'spotirust.playlistSort';
const MAX_SORTS = 200;
const PEEKS_STORAGE_KEY = 'spotirust.peeks';
const MAX_PEEKS = 30;
const MAX_PEEK_TRACKS = 30;
const MAX_PEEK_TEXT = 300;
const MAX_PEEK_ARTISTS = 10;
const PEEK_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DAYLIST_ID = '37i9dQZF1EP6YuccBxUcC1';
// Heures où la daylist change de tranche : les mêmes que celles de sa vignette.
const DAYLIST_TURNS = [5, 12, 18, 22];
const TRACK_URI_PATTERN = /^spotify:track:[0-9A-Za-z]{22}$/;
const COVER_URL_PATTERN = /^https:\/\/[a-z0-9.-]+\.(?:scdn\.co|spotifycdn\.com)\//;
const STORAGE_ERROR = 'Impossible d’enregistrer ce changement.';
const PLAYLIST_ID = '[0-9A-Za-z]{22}';
const PLAYLIST_ID_PATTERN = new RegExp(`^${PLAYLIST_ID}$`);
const PLAYLIST_URI_PATTERN = new RegExp(`^spotify:playlist:(${PLAYLIST_ID})$`);
const PLAYLIST_URL_PATTERN = new RegExp(`^https://open\\.spotify\\.com/(?:intl-[0-9A-Za-z-]{2,10}/)?playlist/(${PLAYLIST_ID})/?(?:[?#]\\S*)?$`);

export const LIKED_ID = 'liked';
export const EPISODES_ID = 'episodes';
export const REWIND_ID = 'rewind';
// Rewind Machine joue une liste de titres sans contexte Spotify : cette adresse maison la désigne.
export const REWIND_SOURCE_URI = 'spotirust:rewind';
const ARTIST_KEY_PATTERN = new RegExp(`^artist:${PLAYLIST_ID}$`);
const FOLLOWED_PAGE = 50;
const MAX_FOLLOWED_PAGES = 10;
const RECENT_STORAGE_KEY = 'spotirust.sidebarRecent';
const MAX_RECENT = 600;
export const SORT_KEYS = ['custom', 'title', 'artist', 'album', 'added', 'duration'];
export const DEFAULT_SORT = Object.freeze({ key: 'custom', desc: false });

export const isDenied = (error) => DENIED_STATUSES.includes(error?.status);

// Une requête par session : la promesse est gardée, sauf en cas d'échec pour permettre un nouvel essai.
function cached(load) {
  let pending = null;
  return {
    read() {
      if (pending) return pending;
      const current = load().catch((error) => {
        if (pending === current) pending = null;
        throw error;
      });
      pending = current;
      return current;
    },
    reset() {
      pending = null;
    },
  };
}

function cachedList(label, load) {
  return cached(async () => {
    const items = await load();
    log(`${label} : ${items.length}`);
    return items;
  });
}

let libraryIds = new Set();
let libraryList = null;
let userId = null;
const libraryListeners = new Set();

// Prévient la barre latérale : playlist ajoutée, retirée, renommée, ou dossiers modifiés.
export function onLibraryChange(listener) {
  libraryListeners.add(listener);
  return () => libraryListeners.delete(listener);
}

function emitLibraryChange() {
  for (const listener of libraryListeners) listener();
}

// Archives : playlists cachées de la barre latérale sans être supprimées ni retirées de la bibliothèque Spotify.
const ARCHIVE_KEY = 'spotirust-archives';
const ARCHIVE_ID = new RegExp(`^${PLAYLIST_ID}$`);

export function readArchives() {
  try {
    const raw = JSON.parse(localStorage.getItem(ARCHIVE_KEY));
    return Array.isArray(raw) ? raw.filter((entry) => ARCHIVE_ID.test(entry?.id ?? '')).map((entry) => ({ id: entry.id, name: typeof entry.name === 'string' ? entry.name : '', at: Number(entry.at) || 0 })) : [];
  } catch {
    return [];
  }
}

export const isArchived = (id) => readArchives().some((entry) => entry.id === id);

export function setArchived(playlist, archived) {
  const rest = readArchives().filter((entry) => entry.id !== playlist.id);
  const next = archived ? [{ id: playlist.id, name: playlist.name ?? '', at: Date.now() }, ...rest] : rest;
  localStorage.setItem(ARCHIVE_KEY, JSON.stringify(next));
  emitLibraryChange();
}

const profile = cached(async () => {
  const user = await get('/v1/me');
  userId = typeof user?.id === 'string' ? user.id : null;
  return user;
});

export const loadProfile = () => profile.read();

async function fetchPlaylists() {
  const playlists = [];
  for (let offset = 0; offset < MAX_PLAYLISTS; offset += PLAYLIST_PAGE) {
    const page = await getFast('/v1/me/playlists', { limit: PLAYLIST_PAGE, offset }, refreshPlaylists);
    playlists.push(...(page?.items ?? []).filter(Boolean));
    if (!page?.next) break;
  }
  // Le profil sert à reconnaître les playlists de l'utilisateur : sans lui, elles sont traitées comme celles d'un autre.
  await profile.read().catch((error) => log(`profil indisponible : ${error.status ?? error.name}`));
  libraryIds = new Set(playlists.map((playlist) => playlist.id));
  libraryList = playlists;
  return playlists;
}

async function fetchTop(kind, limit, timeRange) {
  const page = await get(`/v1/me/top/${kind}`, { limit, time_range: timeRange });
  return (page?.items ?? []).filter(Boolean);
}

const playlists = cachedList('playlists de la bibliothèque', fetchPlaylists);

// La liste affichée venait de la mémoire et Spotify en renvoie une autre : elle est relue, et la barre latérale prévenue.
function refreshPlaylists() {
  playlists.reset();
  playlists.read().then(emitLibraryChange, (error) => log(`playlists non rafraîchies : ${error.status ?? error.name}`));
}
// Artistes suivis, parcourus par curseur : ils prennent place dans la liste latérale avec les playlists.
async function fetchFollowed() {
  const artists = [];
  let after = null;
  for (let page = 0; page < MAX_FOLLOWED_PAGES; page++) {
    const body = await get('/v1/me/following', { type: 'artist', limit: FOLLOWED_PAGE, ...(after ? { after } : {}) });
    artists.push(...(body?.artists?.items ?? []).filter((artist) => PLAYLIST_ID_PATTERN.test(artist?.id ?? '')));
    after = body?.artists?.cursors?.after ?? null;
    if (!after || !body?.artists?.next) break;
  }
  return artists;
}

const followed = cachedList('artistes suivis', fetchFollowed);
export const loadFollowedArtists = followed.read;

// Suivi ou abandon d'un artiste : la liste est corrigée sur place, sans relire Spotify.
export function changeFollowed(artist, following) {
  followed.read().then((artists) => {
    const index = artists.findIndex((entry) => entry.id === artist?.id);
    if (following && index < 0 && PLAYLIST_ID_PATTERN.test(artist?.id ?? '')) artists.unshift(artist);
    if (!following && index >= 0) artists.splice(index, 1);
    emitLibraryChange();
  }, (error) => log(`artistes suivis non mis à jour : ${error.status ?? error.name}`));
}

const topArtists = cachedList('top artistes', () => fetchTop('artists', TOP_ARTISTS_LIMIT, TOP_ARTISTS_RANGE));
const topTracks = cachedList('top titres', () => fetchTop('tracks', TOP_TRACKS_LIMIT, TOP_TRACKS_RANGE));
const pinnedDetails = new Map();

export const loadPlaylists = playlists.read;
export const loadTopArtists = topArtists.read;
export const loadTopTracks = topTracks.read;

export async function findPlaylist(id) {
  return (await loadPlaylists()).find((playlist) => playlist.id === id) ?? null;
}

export const isLibraryPlaylist = (id) => libraryIds.has(id);
export const knownPlaylist = (id) => libraryList?.find((playlist) => playlist.id === id) ?? null;
export const isOwnPlaylist = (playlist) => Boolean(userId) && playlist?.owner?.id === userId;
export const isEditablePlaylist = (playlist) => playlist?.collaborative === true || isOwnPlaylist(playlist);

export function rememberPlaylist(playlist) {
  if (!PLAYLIST_ID_PATTERN.test(playlist?.id ?? '')) return;
  // Liste pas encore lue, ou entrée sans nom : Spotify la redonne complète, la barre latérale suit.
  if (!libraryList || !playlist.name) {
    refreshPlaylists();
    return;
  }
  if (libraryIds.has(playlist.id)) return;
  libraryList.unshift(playlist);
  libraryIds.add(playlist.id);
  emitLibraryChange();
}

export function forgetPlaylist(id) {
  if (!libraryList || !libraryIds.has(id)) return;
  libraryList.splice(libraryList.findIndex((playlist) => playlist.id === id), 1);
  libraryIds.delete(id);
  emitLibraryChange();
}

export function patchPlaylist(id, patch) {
  const playlist = knownPlaylist(id);
  if (!playlist) return;
  Object.assign(playlist, patch);
  emitLibraryChange();
}

// Modifiable = l'utilisateur en est propriétaire, ou la playlist est collaborative.
export async function loadEditablePlaylists() {
  const [, all] = await Promise.all([profile.read(), loadPlaylists()]);
  return all.filter((playlist) => PLAYLIST_ID_PATTERN.test(playlist.id ?? '') && isEditablePlaylist(playlist));
}

export function clearLibrary() {
  clearCache();
  playlists.reset();
  followed.reset();
  topArtists.reset();
  topTracks.reset();
  profile.reset();
  libraryIds = new Set();
  libraryList = null;
  userId = null;
  pinnedDetails.clear();
}

export function parsePlaylistLink(text) {
  const value = String(text).trim();
  return (PLAYLIST_URI_PATTERN.exec(value) ?? PLAYLIST_URL_PATTERN.exec(value))?.[1] ?? null;
}

export function playlistIdFromUri(uri) {
  return PLAYLIST_URI_PATTERN.exec(uri ?? '')?.[1] ?? null;
}

const cleanName = (name) => name.trim().slice(0, MAX_PINNED_NAME) || PINNED_DEFAULT_NAME;

function isValidPin(entry) {
  return entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && PLAYLIST_ID_PATTERN.test(entry.id) && typeof entry.name === 'string';
}

export function readPinned() {
  const stored = localStorage.getItem(PINNED_STORAGE_KEY);
  if (stored === null) return [];
  let entries;
  try {
    entries = JSON.parse(stored);
  } catch {
    // Le message du moteur JSON cite le contenu : on ne le journalise pas.
    log('épingles illisibles : JSON invalide');
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const seen = new Set();
  return entries
    .filter((entry) => isValidPin(entry) && !seen.has(entry.id) && seen.add(entry.id))
    .slice(0, MAX_PINNED)
    .map(({ id, name }) => ({ id, name: cleanName(name) }));
}

function writePinned(pins) {
  try {
    localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(pins));
  } catch (error) {
    log(`épingles non enregistrées : ${error.name}`);
    return false;
  }
  log(`épingles : ${pins.length}`);
  emitLibraryChange();
  return true;
}

export function findPinned(id) {
  return readPinned().find((pin) => pin.id === id) ?? null;
}

export function pinPlaylist(id) {
  const pins = readPinned();
  const existing = pins.find((pin) => pin.id === id);
  if (existing) return existing;
  if (pins.length >= MAX_PINNED) throw new Error(`Limite de ${MAX_PINNED} playlists épinglées atteinte.`);
  const pin = { id, name: PINNED_DEFAULT_NAME };
  if (!writePinned([...pins, pin])) throw new Error('Impossible d’enregistrer cette playlist.');
  return pin;
}

export function unpinPlaylist(id) {
  writePinned(readPinned().filter((pin) => pin.id !== id));
}

// Renvoie le nom enregistré, ou null si rien n'a changé.
export function renamePinned(id, name) {
  if (typeof name !== 'string') return null;
  const cleaned = cleanName(name);
  const pins = readPinned();
  const pin = pins.find((entry) => entry.id === id);
  if (!pin || pin.name === cleaned) return null;
  pin.name = cleaned;
  return writePinned(pins) ? cleaned : null;
}

const PUBLIC_CARD_URL = 'https://open.spotify.com/oembed';
const PUBLIC_IMAGE_HOSTS = /(^|\.)(spotifycdn\.com|scdn\.co)$/;
const PUBLIC_IMAGE_SIDE = 300;
const publicImages = new Map();

function publicImage(address) {
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && PUBLIC_IMAGE_HOSTS.test(url.hostname) ? [{ url: url.href, width: PUBLIC_IMAGE_SIDE, height: PUBLIC_IMAGE_SIDE }] : null;
  } catch {
    return null;
  }
}

// Fiche publique d'une playlist (nom et pochette), servie sans compte par Spotify : seul l'identifiant de la playlist est envoyé.
async function loadPublicCard(id) {
  const query = new URLSearchParams({ url: `https://open.spotify.com/playlist/${id}` });
  const response = await fetch(`${PUBLIC_CARD_URL}?${query}`, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!response.ok) {
    log(`épingle : fiche publique refusée (${response.status})`);
    return null;
  }
  const card = await response.json();
  // Un nom déjà appris du lecteur (dans la langue du compte) l'emporte sur celui de la fiche.
  const learned = findPinned(id)?.name;
  const title = typeof card?.title === 'string' && card.title.trim() ? card.title : null;
  const name = learned && learned !== PINNED_DEFAULT_NAME ? learned : title;
  const images = typeof card?.thumbnail_url === 'string' ? publicImage(card.thumbnail_url) : null;
  if (images) publicImages.set(id, images);
  if (name) renamePinned(id, name);
  return name || images ? { name, images } : null;
}

// Pochette publique déjà connue d'une playlist que l'API refuse, ou null.
export const knownImages = (id) => publicImages.get(id) ?? null;

// Spotify refuse (403/404) le détail de ses propres playlists à une app tierce : on se rabat sur leur fiche publique.
export function loadPinnedDetails(id) {
  const known = pinnedDetails.get(id);
  if (known) return known;
  const current = get(`/v1/playlists/${id}`).then(
    (playlist) => ({ name: playlist?.name, images: playlist?.images }),
    (error) => {
      if (isDenied(error)) {
        return loadPublicCard(id).catch((cardError) => {
          log(`épingle : fiche publique indisponible (${cardError.name})`);
          return null;
        });
      }
      if (pinnedDetails.get(id) === current) pinnedDetails.delete(id);
      throw error;
    },
  );
  pinnedDetails.set(id, current);
  return current;
}

// Favoris de la barre latérale : playlists de la bibliothèque remontées en haut de la liste.
// Sans rapport avec les épingles ci-dessus, qui ajoutent à l'accueil des playlists Spotify par lien.
export function readSidebarPins() {
  let ids;
  try {
    ids = JSON.parse(localStorage.getItem(SIDEBAR_PINS_STORAGE_KEY) ?? '[]');
  } catch {
    log('favoris de la barre latérale illisibles : JSON invalide');
    return [];
  }
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.filter(isPinKey))].slice(0, MAX_SIDEBAR_PINS);
}

const isPinKey = (id) => typeof id === 'string' && (PLAYLIST_ID_PATTERN.test(id) || ARTIST_KEY_PATTERN.test(id) || id === EPISODES_ID || id === REWIND_ID);

// « Titres likés » est épinglé tant que l'utilisateur n'a pas choisi le contraire.
const isLikedPinned = () => localStorage.getItem(LIKED_PIN_STORAGE_KEY) !== LIKED_UNPINNED;

export const isSidebarPinned = (id) => (id === LIKED_ID ? isLikedPinned() : readSidebarPins().includes(id));

function store(key, value, label) {
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    log(`${label} non enregistrés : ${error.name}`);
    throw new Error(STORAGE_ERROR);
  }
}

function toggleLikedPin() {
  const pinned = !isLikedPinned();
  store(LIKED_PIN_STORAGE_KEY, pinned ? LIKED_PINNED : LIKED_UNPINNED, 'favoris');
  return pinned;
}

// Renvoie le nouvel état : true si la playlist est désormais épinglée.
export function toggleSidebarPin(id) {
  return setSidebarPin(id, !isSidebarPinned(id));
}

// Renvoie l'état obtenu ; sert au menu comme au glisser-déposer de la liste.
export function setSidebarPin(id, wanted) {
  if (id === LIKED_ID) {
    if (isLikedPinned() !== wanted) toggleLikedPin();
    return wanted;
  }
  if (!isPinKey(id)) throw new Error('Élément non reconnu.');
  const pins = readSidebarPins();
  if (pins.includes(id) === wanted) return wanted;
  // Les favoris de playlists sorties de la bibliothèque sont oubliés au passage, pour ne pas peser dans la limite.
  const linked = new Set(readPinned().map((pin) => pin.id));
  const kept = libraryIds.size ? pins.filter((pin) => !PLAYLIST_ID_PATTERN.test(pin) || libraryIds.has(pin) || linked.has(pin)) : pins;
  if (wanted && kept.length >= MAX_SIDEBAR_PINS) throw new Error(`Limite de ${MAX_SIDEBAR_PINS} éléments épinglés atteinte.`);
  const next = wanted ? [...kept, id] : kept.filter((pin) => pin !== id);
  store(SIDEBAR_PINS_STORAGE_KEY, JSON.stringify(next), 'favoris de la barre latérale');
  log(`favoris de la barre latérale : ${next.length}`);
  return wanted;
}

// Dernière écoute de chaque élément de la liste, par clé de page (« playlist:id », « artist:id », « liked », « episodes »).
export function readRecent() {
  const stored = readStored(RECENT_STORAGE_KEY, 'dernières écoutes');
  return stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
}

// Sans `at`, l'élément passe en tête ; avec, il prend ce rang (glisser-déposer dans la liste).
export function markRecent(key, at = Date.now(), silent = false) {
  if (typeof key !== 'string' || !key) return;
  const entries = Object.entries(readRecent()).filter(([other, value]) => other !== key && Number.isFinite(value));
  entries.push([key, at]);
  entries.sort((first, second) => first[1] - second[1]);
  try {
    store(RECENT_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries.slice(-MAX_RECENT))), 'dernières écoutes');
  } catch (error) {
    log(`dernière écoute non mémorisée : ${error.message}`);
  }
  if (!silent) emitLibraryChange();
}

// Ordre posé à la main : le premier reçoit le rang le plus récent, les suivants juste en dessous.
export function orderRecent(keys) {
  const now = Date.now();
  keys.forEach((key, index) => markRecent(key, now - index, true));
  emitLibraryChange();
}

// Clé de page d'une route, si elle a sa place dans la liste latérale.
export function routeKey(route) {
  if (route?.name === LIKED_ID || route?.name === EPISODES_ID || route?.name === REWIND_ID) return route.name;
  if ((route?.name === 'playlist' || route?.name === 'artist') && PLAYLIST_ID_PATTERN.test(route.id ?? '')) return `${route.name}:${route.id}`;
  return null;
}

// Clé de page de ce qui joue : playlist, artiste, titres likés ou épisodes enregistrés.
export function contextKey(uri) {
  if (uri === REWIND_SOURCE_URI) return REWIND_ID;
  const parts = typeof uri === 'string' ? uri.split(':') : [];
  if (parts[0] !== 'spotify') return null;
  if ((parts[1] === 'playlist' || parts[1] === 'artist') && PLAYLIST_ID_PATTERN.test(parts[2] ?? '')) return `${parts[1]}:${parts[2]}`;
  if (parts[1] === 'user' && parts[3] === 'collection') return parts[4] === 'your-episodes' ? EPISODES_ID : parts.length === 4 ? LIKED_ID : null;
  if (parts[1] === 'collection' && parts.length === 2) return LIKED_ID;
  return null;
}

function readStored(key, label) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    log(`${label} illisibles : JSON invalide`);
    return null;
  }
}

const isListId = (id) => id === LIKED_ID || id === REWIND_ID || (typeof id === 'string' && PLAYLIST_ID_PATTERN.test(id));
const isValidFolder = (entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && FOLDER_ID_PATTERN.test(entry.id) && typeof entry.name === 'string' && Array.isArray(entry.playlists);

// Icônes proposées pour un dossier, avec leur nom : sans choix, le dossier garde l'icône de dossier qui s'ouvre.
export const FOLDER_ICONS = [
  ['disc', 'Disque'], ['heartFilled', 'Cœur'], ['headphones', 'Casque'], ['radio', 'Radio'], ['mix', 'Mix'], ['sparkle', 'Étincelle'],
  ['moon', 'Lune'], ['podcast', 'Podcast'], ['globe', 'Monde'], ['home', 'Maison'], ['user', 'Personne'], ['chart', 'Graphique'],
  ['lyrics', 'Paroles'], ['speaker', 'Enceinte'], ['dice', 'Dé'],
];
const isFolderIcon = (name) => FOLDER_ICONS.some(([id]) => id === name);

function cleanFolderName(name) {
  const cleaned = String(name).trim().slice(0, MAX_FOLDER_NAME);
  if (!cleaned) throw new Error('Donne un nom au dossier.');
  return cleaned;
}

// Dossiers locaux à SpotiRust : l'API Spotify n'expose pas ceux du compte. Une playlist n'est rangée que dans un seul dossier.
export function readFolders() {
  const entries = readStored(FOLDERS_STORAGE_KEY, 'dossiers');
  if (!Array.isArray(entries)) return [];
  const folderIds = new Set();
  const placed = new Set();
  return entries
    .filter((entry) => isValidFolder(entry) && entry.name.trim() && !folderIds.has(entry.id) && folderIds.add(entry.id))
    .slice(0, MAX_FOLDERS)
    .map((entry) => ({
      id: entry.id,
      name: entry.name.trim().slice(0, MAX_FOLDER_NAME),
      collapsed: entry.collapsed === true,
      icon: isFolderIcon(entry.icon) ? entry.icon : null,
      playlists: entry.playlists.filter((id) => isListId(id) && !placed.has(id) && placed.add(id)).slice(0, MAX_FOLDER_ITEMS),
    }));
}

function writeFolders(folders) {
  store(FOLDERS_STORAGE_KEY, JSON.stringify(folders), 'dossiers');
  log(`dossiers : ${folders.length}`);
  emitLibraryChange();
}

export const folderOf = (itemId) => readFolders().find((folder) => folder.playlists.includes(itemId)) ?? null;

export function createFolder(name) {
  const folders = readFolders();
  if (folders.length >= MAX_FOLDERS) throw new Error(`Limite de ${MAX_FOLDERS} dossiers atteinte.`);
  const folder = { id: `f${crypto.randomUUID().replaceAll('-', '').slice(0, FOLDER_ID_LENGTH)}`, name: cleanFolderName(name), collapsed: false, playlists: [] };
  writeFolders([...folders, folder]);
  return folder;
}

function changeFolder(id, change) {
  const folders = readFolders();
  const folder = folders.find((entry) => entry.id === id);
  if (!folder) throw new Error('Dossier introuvable.');
  change(folder);
  writeFolders(folders);
}

export const renameFolder = (id, name) => changeFolder(id, (folder) => {
  folder.name = cleanFolderName(name);
});

export const setFolderIcon = (id, name) => changeFolder(id, (folder) => {
  folder.icon = isFolderIcon(name) ? name : null;
});

export const toggleFolder = (id) => changeFolder(id, (folder) => {
  folder.collapsed = !folder.collapsed;
});

export function deleteFolder(id) {
  writeFolders(readFolders().filter((folder) => folder.id !== id));
}

// « folderId » à null sort la playlist de son dossier.
export function moveToFolder(itemId, folderId) {
  if (!isListId(itemId)) throw new Error('Playlist non reconnue.');
  const folders = readFolders();
  const target = folderId === null ? null : folders.find((folder) => folder.id === folderId);
  if (folderId !== null && !target) throw new Error('Dossier introuvable.');
  if (target && target.playlists.length >= MAX_FOLDER_ITEMS) throw new Error('Ce dossier est plein.');
  for (const folder of folders) folder.playlists = folder.playlists.filter((id) => id !== itemId);
  target?.playlists.push(itemId);
  if (target) target.collapsed = false;
  writeFolders(folders);
}

const isSortedList = (id) => id === LIKED_ID || PLAYLIST_ID_PATTERN.test(id);

function readSorts() {
  const stored = readStored(SORT_STORAGE_KEY, 'tris');
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return [];
  return Object.entries(stored)
    .filter(([id, sort]) => isSortedList(id) && SORT_KEYS.includes(sort?.key) && typeof sort.desc === 'boolean')
    .slice(-MAX_SORTS);
}

// Le tri est mémorisé par playlist, comme dans Spotify.
export function readSort(id) {
  const sort = readSorts().find(([key]) => key === id)?.[1];
  return sort ? { key: sort.key, desc: sort.desc } : { ...DEFAULT_SORT };
}

export function writeSort(id, sort) {
  if (!isSortedList(id) || !SORT_KEYS.includes(sort.key)) return;
  const others = readSorts().filter(([key]) => key !== id);
  const isDefault = sort.key === DEFAULT_SORT.key && !sort.desc;
  const next = isDefault ? others : [...others, [id, { key: sort.key, desc: Boolean(sort.desc) }]];
  try {
    store(SORT_STORAGE_KEY, JSON.stringify(Object.fromEntries(next.slice(-MAX_SORTS))), 'tris');
  } catch (error) {
    log(`tri non mémorisé : ${error.message}`);
  }
}

const isThumbStyle = (pref) => THUMB_STYLES.includes(pref?.style) && Number.isInteger(pref.size) && pref.size >= 1 && pref.size <= THUMB_SIZES
  && Number.isInteger(pref.tint) && pref.tint >= 0 && pref.tint < THUMB_TINTS.length
  && (pref.base === undefined || THUMB_BASES.includes(pref.base))
  && (pref.seed === undefined || (Number.isInteger(pref.seed) && pref.seed >= 0 && pref.seed <= THUMB_SEED_MAX));
// Les réglages enregistrés avant le choix du fond n'en portent pas : ils gardent la pochette.
const cleanThumbStyle = (pref) => ({ style: pref.style, size: pref.size, tint: pref.tint, base: pref.base ?? THUMB_BASES[0], seed: pref.seed ?? 0 });

// Miniatures choisies par l'utilisateur : style et réglages seulement, jamais l'image. Lu une fois, puis gardé en mémoire
// car chaque vignette affichée le consulte.
let thumbStyles = null;

function loadThumbStyles() {
  const stored = readStored(THUMBS_STORAGE_KEY, 'miniatures');
  const entries = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? Object.entries(stored) : [];
  return new Map(entries
    .filter(([id, pref]) => isListId(id) && isThumbStyle(pref))
    .slice(-MAX_THUMB_STYLES)
    .map(([id, pref]) => [id, cleanThumbStyle(pref)]));
}

export function readThumbStyle(id) {
  thumbStyles ??= loadThumbStyles();
  return thumbStyles.get(id) ?? null;
}

// Images choisies par l'utilisateur pour ses miniatures (JPEG carré en data URL), gardées dans le stockage de l'app :
// trop lourdes pour le localStorage. Lues au démarrage ; les vignettes se redessinent une fois qu'elles sont là.
const THUMB_IMAGES_KEY = 'thumb-images';
const THUMB_IMAGE_PATTERN = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
let thumbImages = new Map();
const thumbImagesReady = request('store_get', { key: THUMB_IMAGES_KEY }).then((stored) => {
  const entries = stored && typeof stored === 'object' ? Object.entries(stored) : [];
  thumbImages = new Map(entries.filter(([id, url]) => isListId(id) && typeof url === 'string' && THUMB_IMAGE_PATTERN.test(url)));
  if (thumbImages.size) emitLibraryChange();
}, (error) => log(`images de miniatures illisibles : ${error.message}`));

export const readThumbImage = (id) => thumbImages.get(id) ?? null;

export async function writeThumbImage(id, url) {
  await thumbImagesReady;
  if (!isListId(id) || (url !== null && !THUMB_IMAGE_PATTERN.test(url))) throw new Error('Image non reconnue.');
  if (url) thumbImages.set(id, url);
  else thumbImages.delete(id);
  send('store_put', { key: THUMB_IMAGES_KEY, value: Object.fromEntries(thumbImages) });
}

// « pref » à null rend sa miniature d'origine à la playlist.
export function writeThumbStyle(id, pref) {
  if (!isListId(id) || (pref !== null && !isThumbStyle(pref))) throw new Error('Miniature non reconnue.');
  thumbStyles ??= loadThumbStyles();
  thumbStyles.delete(id);
  if (pref) thumbStyles.set(id, cleanThumbStyle(pref));
  store(THUMBS_STORAGE_KEY, JSON.stringify(Object.fromEntries([...thumbStyles].slice(-MAX_THUMB_STYLES))), 'miniatures');
  emitLibraryChange();
}

const isPeekText = (value) => typeof value === 'string' && value.length <= MAX_PEEK_TEXT;
const cleanId = (id) => (typeof id === 'string' && PLAYLIST_ID_PATTERN.test(id) ? id : null);

// Ne garde d'un titre que ce qu'une ligne affiche ; sert à l'écriture comme à la relecture du stockage.
function cleanPeekTrack(track) {
  if (!TRACK_URI_PATTERN.test(track?.uri ?? '') || !isPeekText(track.name)) return null;
  const artists = (Array.isArray(track.artists) ? track.artists : [])
    .filter((artist) => isPeekText(artist?.name))
    .slice(0, MAX_PEEK_ARTISTS)
    .map((artist) => ({ id: cleanId(artist.id), name: artist.name }));
  const image = (Array.isArray(track.album?.images) ? track.album.images : []).filter((entry) => typeof entry?.url === 'string' && COVER_URL_PATTERN.test(entry.url)).at(-1);
  const album = isPeekText(track.album?.name) ? { id: cleanId(track.album.id), name: track.album.name, images: image ? [{ url: image.url }] : [] } : null;
  return {
    type: 'track',
    id: track.uri.split(':')[2],
    uri: track.uri,
    name: track.name,
    artists,
    album,
    duration_ms: Number.isFinite(track.duration_ms) && track.duration_ms > 0 ? Math.round(track.duration_ms) : 0,
  };
}

function readPeeks() {
  const stored = readStored(PEEKS_STORAGE_KEY, 'aperçus');
  return stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? Object.entries(stored).filter(([id, entry]) => cleanId(id) && Number.isFinite(entry?.expires) && Array.isArray(entry.tracks)) : [];
}

function peekExpiry(id, now) {
  if (id !== DAYLIST_ID) return now + PEEK_LIFETIME_MS;
  const turn = new Date(now);
  const hour = DAYLIST_TURNS.find((candidate) => candidate > turn.getHours());
  if (hour === undefined) turn.setDate(turn.getDate() + 1);
  turn.setHours(hour ?? DAYLIST_TURNS[0], 0, 0, 0);
  return turn.getTime();
}

// Premiers titres d'une playlist que l'API refuse de lister, relevés dans la file du lecteur. Null si absents ou périmés.
export function readPeek(id) {
  const entry = readPeeks().find(([key]) => key === id)?.[1];
  const now = Date.now();
  // Une échéance trop lointaine trahit une horloge qui a reculé : l'aperçu est alors tenu pour périmé.
  if (!entry || entry.expires <= now || entry.expires > now + PEEK_LIFETIME_MS) return null;
  const tracks = entry.tracks.slice(0, MAX_PEEK_TRACKS).map(cleanPeekTrack).filter(Boolean);
  return tracks.length ? tracks : null;
}

export function writePeek(id, tracks) {
  const cleaned = tracks.slice(0, MAX_PEEK_TRACKS).map(cleanPeekTrack).filter(Boolean);
  if (!cleanId(id) || cleaned.length === 0) return null;
  const others = readPeeks().filter(([key]) => key !== id);
  try {
    store(PEEKS_STORAGE_KEY, JSON.stringify(Object.fromEntries([...others, [id, { expires: peekExpiry(id, Date.now()), tracks: cleaned }]].slice(-MAX_PEEKS))), 'aperçus');
  } catch (error) {
    log(`aperçu non mémorisé : ${error.message}`);
  }
  return cleaned;
}
