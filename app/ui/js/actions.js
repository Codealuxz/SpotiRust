import { get, post, put, del, cooldownLeft, cooldownLabel } from './api.js';
import { log, request, send } from './bridge.js';
import { forgetLikedLibrary, likedLibrary } from './liked-library.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import * as player from './player.js';
import { openMenu, closeMenus, isMenuAnchoredTo, notify, notifyUndo, openDialog } from './menu.js';
import {
  loadPlaylists, loadEditablePlaylists, isLibraryPlaylist, isSidebarPinned, toggleSidebarPin, changeFollowed, EPISODES_ID, REWIND_ID, isArchived, setArchived, knownPlaylist, isOwnPlaylist, isEditablePlaylist,
  rememberPlaylist, forgetPlaylist, patchPlaylist, readFolders, folderOf, createFolder, renameFolder, deleteFolder, moveToFolder, setFolderIcon, FOLDER_ICONS, pinPlaylist, unpinPlaylist, renamePinned, writeThumbStyle, LIKED_ID,
} from './library.js';
import { pickThumbStyle } from './thumb-picker.js';
import { playlistCover, coverUpload } from './thumbs.js';
import { radioFor } from './recommend.js';
import { isRecommended } from './smart-shuffle.js';
import { sleepTimerItem } from './sleep-timer.js';
import { buildMix, mixKindOf } from './mixes.js';
import { isExcluded, setExcluded } from './excluded.js';
import { loadSmart, smartOf, forgetSmart, fillSmart, rulesForm, forgottenRules, SMART_DESCRIPTION, FORGOTTEN_NAME } from './smart.js';
import { describePlaylist, unavailableTracks, playableVersion, replaceTrack } from './playlist-insights.js';
import { exportPlaylist, snapshotBefore, readVersions, restoreVersion, versionLabel, tracksInText, importTracks, IMPORT_MAX_BYTES } from './playlist-tools.js';

// Laisse au lecteur le temps d'annoncer son vrai mode après un lancement.
const STATUS_NETWORK = 0;
const STATUS_BAD_REQUEST = 400;
const STATUS_UNAUTHORIZED = 401;
const STATUS_FORBIDDEN = 403;
const STATUS_NOT_FOUND = 404;
const STATUS_RATE_LIMITED = 429;

const OPEN_URL = 'https://open.spotify.com';
const SPOTIFY_ID = '[0-9A-Za-z]{22}';
const ID_PATTERN = new RegExp(`^${SPOTIFY_ID}$`);
const TRACK_URI_PATTERN = new RegExp(`^spotify:track:(${SPOTIFY_ID})$`);

const PATH_LIBRARY = '/v1/me/library';
const PATH_LIBRARY_CONTAINS = '/v1/me/library/contains';
const PATH_QUEUE = '/v1/me/player/queue';
const PATH_CREATE_PLAYLIST = '/v1/me/playlists';
const CONTAINS_MAX = 40;
const PLAYLIST_PAGE = 50;
const ADD_BATCH = 100;
const QUEUE_BULK_MAX = 50;
const QUEUE_GAP_MS = 120;
const COPY_MAX = 1000;
const DUPLICATE_SCAN_MAX = 500;
const RADIO_LOADING = 'Radio en préparation…';
const RADIO_ERROR = 'Impossible de lancer la radio de ce titre.';
const DUPLICATE_FIELDS = 'total,items(item(uri),track(uri))';
const SOURCE_FIELDS = 'total,next,items(item(uri,is_playable),track(uri,is_playable))';
const KEYBOARD_MENU_INSET = 16;
const MAX_PLAYLIST_NAME = 100;
const MAX_PLAYLIST_DESCRIPTION = 300;
const MAX_FOLDER_NAME = 80;

const MENU_LABELS = {
  track: 'Actions du titre',
  playlist: 'Actions de la playlist',
  album: 'Actions de l’album',
  artist: 'Actions de l’artiste',
  show: 'Actions de l’émission',
  folder: 'Actions du dossier',
  create: 'Créer',
};
const SAVE_PANEL_LABEL = 'Enregistrer le titre';
const SAVE_LABEL = 'Ajouter aux Titres likés';
const SAVED_LABEL = 'Enregistré dans Titres likés : ajouter à une playlist ou retirer';
const LIBRARY_ADD_LABEL = 'Ajouter à la bibliothèque';
const LIBRARY_REMOVE_LABEL = 'Supprimer de la bibliothèque';
// Suivre un artiste passe par la même route de bibliothèque que le reste depuis février 2026.
const LIBRARY_LABELS = {
  artist: { add: 'Suivre', remove: 'Ne plus suivre', added: 'Artiste suivi', removed: 'Tu ne suis plus cet artiste' },
  show: { add: 'Suivre l’émission', remove: 'Ne plus suivre l’émission', added: 'Émission suivie', removed: 'Émission retirée' },
};
const LIKED_NAME = 'Titres likés';
const LIKE_LABEL = 'Enregistrer dans Titres likés';
const UNLIKE_LABEL = 'Retirer des Titres likés';
const UNNAMED_PLAYLIST = 'Playlist sans nom';
const NEW_PLAYLIST = 'Nouvelle playlist';
const NEW_FOLDER = 'Nouveau dossier';
const NO_EDITABLE_PLAYLIST = 'Aucune playlist modifiable';
const PLAYLISTS_UNAVAILABLE = 'Playlists indisponibles pour le moment';

const NETWORK_ERROR = 'Connexion à Spotify impossible. Vérifie le réseau puis réessaie.';
const QUEUE_ERROR = 'Impossible d’ajouter à la file d’attente.';
const QUEUE_NO_DEVICE = 'Aucune lecture en cours : lance un titre avant d’ajouter à la file d’attente.';
const QUEUE_FORBIDDEN = 'Spotify refuse l’ajout à la file d’attente (compte Premium requis).';
const LIKED_ERROR = 'Impossible de mettre à jour les Titres likés.';
const LIBRARY_ERROR = 'Impossible de mettre à jour la bibliothèque.';
const PLAYLIST_ERROR = 'Impossible d’ajouter à la playlist.';
const PLAYLIST_FORBIDDEN = 'Spotify refuse la modification de cette playlist. Si ça concerne toutes tes playlists, déconnecte-toi puis reconnecte-toi pour accorder ce droit à l’app.';
const SOURCE_ERROR = 'Impossible de lire les titres à ajouter.';
const SOURCE_FORBIDDEN = 'Spotify ne laisse pas l’app lire le contenu de cette playlist.';
const SOURCE_EMPTY = 'Aucun titre à ajouter.';
const BULK_BUSY = 'Un ajout est déjà en cours, patiente quelques secondes.';
const CREATE_ERROR = 'Impossible de créer la playlist.';
const EDIT_ERROR = 'Impossible de modifier la playlist.';
const SMART_ERROR = 'Impossible de remplir la playlist intelligente.';
const EXPORT_ERROR = 'Impossible d’exporter la playlist.';
const RESTORE_ERROR = 'Impossible de restaurer cette version.';
const VISIBILITY_ERROR = 'Impossible de changer la visibilité de la playlist.';
const REMOVE_ERROR = 'Impossible de retirer ce titre de la playlist.';
const COPY_ERROR = 'Copie impossible.';

const SEPARATOR = { separator: true };

function createSignal() {
  const listeners = new Set();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(value) {
      for (const listener of listeners) listener(value);
    },
  };
}

const likedChanges = createSignal();
const savedChanges = createSignal();
const queueChanges = createSignal();
const sidebarPinChanges = createSignal();

export const onLikedChange = likedChanges.subscribe;
const likedTotals = createSignal();
export const onLikedTotal = likedTotals.subscribe;

// Playlists où l'on sait un titre présent, pour cette session : relire toutes les playlists à chaque ouverture du panneau coûterait trop d'appels.
const knownPlacements = new Map();

function setPlacement(uri, playlistId, inside) {
  const ids = knownPlacements.get(uri) ?? new Set();
  if (inside) ids.add(playlistId);
  else ids.delete(playlistId);
  if (ids.size) knownPlacements.set(uri, ids);
  else knownPlacements.delete(uri);
}

function placeTrack(uri, playlistId, inside) {
  setPlacement(uri, playlistId, inside);
  repaintSaveButtons(uri);
}

const isPlaced = (uri, playlistId) => knownPlacements.get(uri)?.has(playlistId) === true;

// Le « + » est coché pour un titre liké, mais aussi pour un titre rangé dans une de tes playlists, comme chez Spotify.
const saveStates = new WeakMap();
const saveButtonRefs = new Set();
const sourceUri = (state) => describeTrack(typeof state.source === 'function' ? state.source() : state.source).uri;

function repaintSaveButtons(uri = null) {
  for (const ref of saveButtonRefs) {
    const button = ref.deref();
    if (!button) {
      saveButtonRefs.delete(ref);
      continue;
    }
    const state = saveStates.get(button);
    if (!uri || sourceUri(state) === uri) showSaved(button, state.liked);
  }
}

// Index des titres de tes playlists modifiables, avec leur date d'ajout : il coche le « + » et nourrit Rewind Machine.
// Gardé sur le disque d'une session à l'autre, par version de playlist : seules les playlists modifiées sont relues.
const INDEX_KEY = 'playlist-index';
const INDEX_VERSION = 1;
const INDEX_DELAY_MS = 4000;
const INDEX_CONCURRENCY = 3;
const INDEX_SCAN_MAX = 2000;
const INDEX_TRACK = 'uri,name,duration_ms,artists(id,name),album(id,name,images(url,width))';
const INDEX_FIELDS = `total,items(added_at,item(${INDEX_TRACK}),track(${INDEX_TRACK}))`;
const INDEX_IMAGE_WIDTH = 300;
let indexReady = null;

// Forme compacte : [uri, date d'ajout, titre, durée, [[id, nom] des artistes], [id, nom, image] de l'album].
function compactEntry(entry) {
  const track = entry?.item ?? entry?.track;
  if (!TRACK_URI_PATTERN.test(track?.uri ?? '')) return null;
  const images = track.album?.images ?? [];
  const image = images.find((candidate) => (candidate.width ?? 0) <= INDEX_IMAGE_WIDTH) ?? images[0];
  return [
    track.uri,
    typeof entry.added_at === 'string' ? entry.added_at.slice(0, 10) : null,
    track.name ?? '',
    track.duration_ms ?? 0,
    (track.artists ?? []).map((artist) => [artist.id ?? null, artist.name ?? '']),
    [track.album?.id ?? null, track.album?.name ?? '', image?.url ?? null],
  ];
}

async function playlistEntries(playlistId) {
  const page = (offset) => get(`/v1/playlists/${playlistId}/items`, { limit: PLAYLIST_PAGE, offset, fields: INDEX_FIELDS });
  const first = await page(0);
  const total = Math.min(Number.isFinite(first?.total) ? first.total : 0, INDEX_SCAN_MAX);
  const offsets = [];
  for (let offset = PLAYLIST_PAGE; offset < total; offset += PLAYLIST_PAGE) offsets.push(offset);
  const pages = [first, ...await Promise.all(offsets.map(page))];
  return pages.flatMap((data) => (data?.items ?? []).map(compactEntry)).filter(Boolean);
}

async function buildPlacementIndex() {
  const stored = await request('store_get', { key: INDEX_KEY });
  const known = stored?.version === INDEX_VERSION && stored.playlists && typeof stored.playlists === 'object' ? stored.playlists : {};
  const queue = await loadEditablePlaylists();
  const index = {};
  let read = 0;
  async function worker() {
    for (let playlist = queue.shift(); playlist; playlist = queue.shift()) {
      const cached = known[playlist.id];
      if (cached && playlist.snapshot_id && cached.snapshot === playlist.snapshot_id) {
        index[playlist.id] = cached;
        continue;
      }
      try {
        index[playlist.id] = { snapshot: playlist.snapshot_id ?? null, name: playlist.name ?? '', entries: await playlistEntries(playlist.id) };
        read += 1;
      } catch (error) {
        if (cached) index[playlist.id] = cached;
        log(`index des playlists : une playlist illisible (${statusOf(error)})`);
      }
    }
  }
  await Promise.all(Array.from({ length: INDEX_CONCURRENCY }, worker));
  for (const [playlistId, playlist] of Object.entries(index)) {
    for (const [uri] of playlist.entries ?? []) setPlacement(uri, playlistId, true);
  }
  if (read) send('store_put', { key: INDEX_KEY, value: { version: INDEX_VERSION, playlists: index } });
  repaintSaveButtons();
  log(`index des playlists : ${Object.keys(index).length} playlists, ${read} relues, ${knownPlacements.size} titres`);
  return index;
}

// Index des playlists, construit une fois par session. « soon » : sans attendre le délai laissé au démarrage.
export function playlistIndex({ soon = false } = {}) {
  if (!indexReady) {
    indexReady = new Promise((resolve) => setTimeout(resolve, soon ? 0 : INDEX_DELAY_MS))
      .then(buildPlacementIndex)
      .catch((error) => {
        log(`index des playlists indisponible : ${statusOf(error)}`);
        indexReady = null;
        return {};
      });
  }
  return indexReady;
}

function startPlacementIndex() {
  playlistIndex();
}
export const onQueueChange = queueChanges.subscribe;
export const onSidebarPinsChange = sidebarPinChanges.subscribe;

const statusOf = (error) => error.status ?? error.name;
const playlistLabel = (playlist) => playlist.name || UNNAMED_PLAYLIST;
const quoted = (name) => `« ${name} »`;
const countTitles = (count) => `${count} titre${count > 1 ? 's' : ''}`;
const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const isTrackUri = (uri) => TRACK_URI_PATTERN.test(uri ?? '');

function explain(error, byStatus, fallback) {
  if (error.status === STATUS_NETWORK) return NETWORK_ERROR;
  return byStatus[error.status] ?? fallback;
}

function entityId(entity) {
  const id = entity?.id ?? entity?.uri?.split(':')[2];
  return typeof id === 'string' && ID_PATTERN.test(id) ? id : null;
}

// Les titres viennent de l'API Web (id, album.id) ou du lecteur (URI seulement) : un fichier local n'a ni l'un ni l'autre.
function describeTrack(track) {
  const id = TRACK_URI_PATTERN.exec(track?.uri ?? '')?.[1] ?? null;
  return {
    id,
    uri: id ? track.uri : null,
    playable: Boolean(id) && track.is_playable !== false,
    albumId: entityId(track?.album),
    artists: (track?.artists ?? []).map((artist) => ({ id: entityId(artist), name: artist.name })).filter((artist) => artist.id),
  };
}

// La doc ne précise pas où placer ces paramètres : URL d'abord, corps JSON en repli sur un 400.
async function sendWithFallback(change, path, query, body) {
  try {
    return await change(path, { query });
  } catch (error) {
    if (error.status !== STATUS_BAD_REQUEST) throw error;
    return change(path, { body });
  }
}

// Pendant un blocage imposé par Spotify, un like n'est pas perdu : il est gardé ici et envoyé à la levée du blocage.
const PENDING_LIKES_KEY = 'spotirust.pendingLikes';
const PENDING_RETRY_MS = 60_000;
let pendingTimer = null;

function pendingLikes() {
  try {
    const stored = JSON.parse(localStorage.getItem(PENDING_LIKES_KEY) ?? '{}');
    return stored && typeof stored === 'object' ? stored : {};
  } catch {
    return {};
  }
}

function savePendingLikes(likes) {
  if (Object.keys(likes).length) localStorage.setItem(PENDING_LIKES_KEY, JSON.stringify(likes));
  else localStorage.removeItem(PENDING_LIKES_KEY);
}

function scheduleLikesFlush() {
  clearTimeout(pendingTimer);
  if (!Object.keys(pendingLikes()).length) return;
  pendingTimer = setTimeout(flushPendingLikes, Math.max(cooldownLeft(), 0) + PENDING_RETRY_MS / 6);
}

async function flushPendingLikes() {
  for (const [uri, saved] of Object.entries(pendingLikes())) {
    let outcome = `envoyé (${saved ? 'ajout' : 'retrait'})`;
    try {
      await sendWithFallback(saved ? put : del, PATH_LIBRARY, { uris: uri }, { uris: [uri] });
    } catch (error) {
      if (error.status === STATUS_RATE_LIMITED) break;
      outcome = `abandonné (${error.status ?? error.name})`;
    }
    const left = pendingLikes();
    delete left[uri];
    savePendingLikes(left);
    log(`like en attente ${outcome}`);
  }
  forgetLikedLibrary();
  scheduleLikesFlush();
}

scheduleLikesFlush();

// Titres, albums et playlists passent par la même route de bibliothèque ; seuls les titres comptent comme « likés ».
// Renvoie « pending » quand un like est mis en attente d'un blocage de Spotify.
async function setSaved(uri, saved) {
  let state = 'sent';
  try {
    await sendWithFallback(saved ? put : del, PATH_LIBRARY, { uris: uri }, { uris: [uri] });
    const left = pendingLikes();
    if (uri in left) savePendingLikes((delete left[uri], left));
  } catch (error) {
    if (error.status !== STATUS_RATE_LIMITED || !isTrackUri(uri)) throw error;
    savePendingLikes({ ...pendingLikes(), [uri]: saved });
    scheduleLikesFlush();
    log(`like mis en attente du blocage (${cooldownLabel()})`);
    state = 'pending';
  }
  if (isTrackUri(uri)) forgetLikedLibrary();
  (isTrackUri(uri) ? likedChanges : savedChanges).emit(isTrackUri(uri) ? { uri, liked: saved } : { uri, saved });
  return state;
}

const pendingNotice = (saved) => `${saved ? 'Like gardé' : 'Retrait gardé'} : Spotify bloque l'app encore ${cooldownLabel()}, il sera envoyé ensuite.`;

// Un appel par lot de 40 URI, la limite de la route.
export async function loadSaved(uris) {
  const unique = [...new Set(uris)];
  const saved = new Map();
  for (let start = 0; start < unique.length; start += CONTAINS_MAX) {
    const chunk = unique.slice(start, start + CONTAINS_MAX);
    const values = await get(PATH_LIBRARY_CONTAINS, { uris: chunk.join(',') }).catch((error) => {
      if (error.status !== STATUS_RATE_LIMITED || !chunk.some((uri) => uri in pendingLikes())) throw error;
      return [];
    });
    chunk.forEach((uri, index) => saved.set(uri, Array.isArray(values) && values[index] === true));
  }
  for (const [uri, liked] of Object.entries(pendingLikes())) if (saved.has(uri)) saved.set(uri, liked);
  return saved;
}

export async function isLiked(uri) {
  return (await loadSaved([uri])).get(uri) === true;
}

// L'aléatoire de Spotify sur une grosse playlist ne tire que dans ses premiers titres : la liste entière est mélangée ici,
// depuis l'index local quand il la connaît, sinon relue page par page.
const SHUFFLE_QUEUE = 200;
const PLAYLIST_URI = /^spotify:playlist:([0-9A-Za-z]{22})$/;

function mixedUp(items) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

async function wholePlaylist(playlistId) {
  const indexed = (await playlistIndex({ soon: true }))[playlistId]?.entries;
  const entries = indexed?.length ? indexed : await playlistEntries(playlistId);
  return [...new Set(entries.map(([uri]) => uri).filter(isTrackUri))];
}

// Le titre choisi d'abord, puis tout le reste mélangé : la file envoyée à Spotify ne contient que SHUFFLE_QUEUE titres,
// son propre aléatoire ne tirerait que dans ceux-là.
export function shuffledAfter(firstUri, uris) {
  return [firstUri, ...mixedUp(uris.filter((uri) => uri !== firstUri))].filter(Boolean).slice(0, SHUFFLE_QUEUE);
}

function sourceName(contextUri, known) {
  if (known) return known;
  if (contextUri.endsWith(':collection')) return 'Titres likés';
  return knownPlaylist(PLAYLIST_URI.exec(contextUri)?.[1])?.name ?? 'Playlist';
}

// Une longue playlist pas encore lue demande plusieurs secondes : passé ce délai, la lecture part avec les titres
// déjà affichés. La lecture complète continue et servira au prochain mélange.
const WHOLE_WAIT_MS = 300;
export async function wholeOrShown(whole, shown) {
  const loaded = shown.filter(isTrackUri);
  if (loaded.length < 2) return whole;
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      log(`aléatoire : liste complète trop lente, ${loaded.length} titres affichés mélangés`);
      resolve(loaded);
    }, WHOLE_WAIT_MS);
  });
  return Promise.race([whole.then((uris) => (uris.length ? uris : loaded)), late]).finally(() => clearTimeout(timer));
}

async function wholeSource(contextUri) {
  if (contextUri?.endsWith(':collection')) return ((await likedLibrary()) ?? []).map((track) => track.uri).filter(isTrackUri);
  const playlistId = PLAYLIST_URI.exec(contextUri ?? '')?.[1];
  return playlistId ? wholePlaylist(playlistId) : [];
}

// Aléatoire activé en pleine lecture : le titre en cours continue, la suite est retirée dans toute la liste.
export async function reshuffleAround() {
  const state = player.getState();
  const contextUri = state.context?.uri;
  if (!state.track || state.paused || !contextUri) return;
  const uris = await wholeSource(contextUri).catch((error) => {
    log(`aléatoire : liste complète illisible (${statusOf(error)})`);
    return [];
  });
  const now = player.getState();
  if (uris.length < 2 || now.track?.uri !== state.track.uri || now.paused) return;
  log(`aléatoire : ${uris.length} titres mélangés`);
  await player.play({ uris: shuffledAfter(now.track.uri, uris), positionMs: Math.round(player.currentPosition()), source: { uri: contextUri, name: sourceName(contextUri, state.context.name) } });
}

// Aléatoire coupé en pleine lecture d'une liste mélangée par l'app : la suite reprend dans l'ordre, après le titre en cours.
export async function unshuffleAround() {
  const state = player.getState();
  const contextUri = state.context?.uri;
  if (!state.track || !state.context?.virtual || !contextUri) return;
  const uris = await wholeSource(contextUri).catch((error) => {
    log(`aléatoire : liste complète illisible (${statusOf(error)})`);
    return [];
  });
  const now = player.getState();
  const index = uris.indexOf(now.track?.uri);
  if (index < 0 || now.track?.uri !== state.track.uri || now.shuffle) return;
  log('aléatoire coupé : suite remise dans l’ordre');
  await player.play({ uris: uris.slice(index, index + SHUFFLE_QUEUE), positionMs: Math.round(player.currentPosition()), source: { uri: contextUri, name: sourceName(contextUri, state.context.name) } });
}

// Titre choisi dans une source en aléatoire : il part d'abord, puis toute la source est tirée au sort.
export async function shuffleFrom(contextUri, firstUri, shown = []) {
  const uris = await wholeOrShown(wholeSource(contextUri).catch((error) => {
    log(`aléatoire : liste complète illisible (${statusOf(error)})`);
    return [];
  }), shown);
  if (uris.length < 2) return player.play({ contextUri, offsetUri: firstUri });
  return player.play({ uris: shuffledAfter(firstUri, uris), source: { uri: contextUri, name: sourceName(contextUri, null) } });
}

// Départ sur un titre tiré au sort, puis mode aléatoire : sinon la lecture commence toujours par le premier.
export async function shufflePlay(contextUri, total = null, shown = []) {
  const playlistId = PLAYLIST_URI.exec(contextUri ?? '')?.[1];
  if (playlistId) {
    const uris = await wholeOrShown(wholePlaylist(playlistId).catch((error) => {
      log(`aléatoire : liste complète illisible (${statusOf(error)})`);
      return [];
    }), shown);
    if (uris.length > 1) {
      log(`aléatoire : ${uris.length} titres mélangés`);
      player.setShuffleFor(contextUri, true);
      const name = knownPlaylist(playlistId)?.name ?? 'Playlist';
      await player.play({ uris: mixedUp(uris).slice(0, SHUFFLE_QUEUE), source: { uri: contextUri, name } });
      return;
    }
  }
  const offsetIndex = Number.isFinite(total) && total > 1 ? Math.floor(Math.random() * total) : null;
  player.setShuffleFor(contextUri, true);
  // Le mode de Spotify est réglé avant le lancement : réglé après, il garde parfois la suite du contexte dans l'ordre.
  // S'il le perd ensuite, le lecteur le lui renvoie de lui-même.
  await player.sendSpotifyShuffle(true).catch((error) => log(`aléatoire : réglage avant lecture refusé (${statusOf(error)})`));
  await player.play({ contextUri, offsetIndex });
}

function paintSave(button, liked) {
  button.classList.toggle('is-on', liked);
  button.replaceChildren(icon(liked ? 'checkCircle' : 'plusCircle', Number(button.dataset.size)));
  const label = liked ? SAVED_LABEL : SAVE_LABEL;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-haspopup', liked ? 'menu' : 'false');
}

// Ne repeint que sur un vrai changement : l'icône rejouerait son animation à chaque synchronisation.
export function showSaved(button, liked) {
  const state = saveStates.get(button);
  if (state) state.liked = liked;
  const on = liked || Boolean(state && knownPlacements.has(sourceUri(state)));
  if (button.classList.contains('is-on') !== on) paintSave(button, on);
}

// Spotify accepte les doublons : on relit la playlist avant d'ajouter. Au-delà de la borne, ou si la lecture échoue, l'ajout se fait sans vérification.
async function playlistContains(playlistId, uri) {
  const page = (offset) => get(`/v1/playlists/${playlistId}/items`, { limit: PLAYLIST_PAGE, offset, fields: DUPLICATE_FIELDS });
  const holds = (data) => (data?.items ?? []).some((entry) => (entry?.item ?? entry?.track)?.uri === uri);
  try {
    const first = await page(0);
    if (holds(first)) return true;
    const total = Number.isFinite(first?.total) ? first.total : 0;
    if (total > DUPLICATE_SCAN_MAX) {
      log('doublon non vérifié : playlist trop longue');
      return false;
    }
    const offsets = [];
    for (let offset = PLAYLIST_PAGE; offset < total; offset += PLAYLIST_PAGE) offsets.push(offset);
    return (await Promise.all(offsets.map(page))).some(holds);
  } catch (error) {
    log(`doublon non vérifié : ${statusOf(error)}`);
    return false;
  }
}

// Titres lisibles d'une playlist ou d'un album, page après page, jusqu'à « max ».
async function collectUris(kind, id, max) {
  const load = kind === 'album'
    ? (offset) => get(`/v1/albums/${id}/tracks`, { limit: PLAYLIST_PAGE, offset })
    : (offset) => get(`/v1/playlists/${id}/items`, { limit: PLAYLIST_PAGE, offset, fields: SOURCE_FIELDS });
  const uris = [];
  let more = true;
  for (let offset = 0; more && uris.length < max; offset += PLAYLIST_PAGE) {
    const page = await load(offset);
    const items = page?.items ?? [];
    for (const entry of items) {
      const item = kind === 'album' ? entry : entry?.item ?? entry?.track;
      if (isTrackUri(item?.uri) && item.is_playable !== false) uris.push(item.uri);
    }
    more = Boolean(page?.next) && items.length > 0;
  }
  return { uris: uris.slice(0, max), truncated: more || uris.length > max };
}

// Repli pour un presse-papiers refusé : copie d'une sélection, puis le focus revient où il était.
function copyFromSelection(text) {
  const focused = document.activeElement;
  const field = el('textarea', { class: 'menu-clipboard', attrs: { readonly: true, tabindex: '-1', 'aria-hidden': 'true' } });
  field.value = text;
  document.body.append(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  return copied;
}

export async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch (error) {
    log(`presse-papiers : API refusée (${error.name})`);
  }
  if (!copyFromSelection(text)) throw new Error('copie refusée');
}

function askPlaylistDetails(title, confirmLabel, { name, description }) {
  return openDialog({
    title,
    confirmLabel,
    fields: [
      { name: 'name', label: 'Nom', value: name, maxLength: MAX_PLAYLIST_NAME, required: true },
      { name: 'description', label: 'Description (facultative)', value: description, maxLength: MAX_PLAYLIST_DESCRIPTION, multiline: true },
    ],
  });
}

const askFolderName = (title, confirmLabel, name) => openDialog({
  title,
  confirmLabel,
  fields: [{ name: 'name', label: 'Nom du dossier', value: name, maxLength: MAX_FOLDER_NAME, required: true }],
});

function createActions({ navigate, toast, currentRoute, reload, playLiked }) {
  const adding = new Set();
  let bulkRunning = false;

  let radioLoading = false;

  function fail(action, error, message) {
    log(`${action} en échec : ${statusOf(error)}`);
    toast(message);
  }

  const report = (error) => toast(error.message ?? String(error));

  function reloadIfShown(playlistId) {
    const route = currentRoute();
    if (route?.name === 'playlist' && route.id === playlistId) reload();
  }

  // Chaque titre grisé, avec la version jouable trouvée : remplacement un par un, ou tous d'un coup.
  async function repairDialog(playlist, found) {
    let changed = false;
    let saved = false;
    async function swap(item, status) {
      if (item.done || !item.replacement) return;
      if (!saved) {
        await snapshotBefore(playlist.id, playlist.name ?? '');
        saved = true;
      }
      await replaceTrack(playlist.id, item.entry, item.replacement);
      item.done = true;
      changed = true;
      status.replaceChildren(document.createTextNode('Remplacé'));
    }
    const rows = found.map((item) => {
      const { track } = item.entry;
      const status = el('span', { class: 'repair-status' });
      if (item.replacement) {
        const year = item.replacement.album?.release_date?.slice(0, 4);
        const button = el('button', { class: 'dialog-button', text: 'Remplacer', attrs: { type: 'button' } });
        button.addEventListener('click', () => {
          button.disabled = true;
          swap(item, status).catch((error) => {
            button.disabled = false;
            fail('remplacement de titre', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, 'Remplacement refusé par Spotify.'));
          });
        });
        status.append(el('span', { class: 'repair-version', text: [item.replacement.album?.name, year].filter(Boolean).join(' · ') }), button);
      } else {
        status.append(document.createTextNode('Aucune autre version'));
      }
      return el('li', { class: 'repair-row' }, [
        el('span', { class: 'repair-track' }, [el('strong', { text: track.name ?? '' }), el('span', { text: (track.artists ?? []).map((artist) => artist.name).join(', ') })]),
        status,
      ]);
    });
    const available = found.filter((item) => item.replacement).length;
    const all = await openDialog({
      title: `${countTitles(found.length)} indisponible${found.length > 1 ? 's' : ''}`,
      message: available ? `Une version jouable a été trouvée pour ${available} d’entre eux. Elle prend la place de l’ancienne, au même endroit.` : 'Aucune version jouable trouvée sous le même nom et le même artiste.',
      body: el('ul', { class: 'repair-list' }, rows),
      confirmLabel: available ? 'Tout remplacer' : 'OK',
      cancelLabel: available ? 'Fermer' : 'Annuler',
    });
    if (all && available) {
      let failed = 0;
      for (const [index, item] of found.entries()) {
        await swap(item, rows[index].lastChild).catch((error) => {
          failed += 1;
          log(`remplacement de titre en échec : ${statusOf(error)}`);
        });
      }
      notify(failed ? `${failed} remplacement${failed > 1 ? 's' : ''} refusé${failed > 1 ? 's' : ''} par Spotify` : 'Titres remplacés');
    }
    if (changed) reloadIfShown(playlist.id);
  }

  // Un seul ajout en nombre à la fois : deux boucles en parallèle doubleraient la cadence des appels.
  async function bulk(run) {
    if (bulkRunning) {
      toast(BULK_BUSY);
      return;
    }
    bulkRunning = true;
    try {
      await run();
    } finally {
      bulkRunning = false;
    }
  }

  async function readSource(kind, id, max) {
    try {
      const source = await collectUris(kind, id, max);
      if (source.uris.length === 0) toast(SOURCE_EMPTY);
      return source.uris.length ? source : null;
    } catch (error) {
      fail('lecture des titres à ajouter', error, explain(error, { [STATUS_FORBIDDEN]: SOURCE_FORBIDDEN, [STATUS_NOT_FOUND]: SOURCE_FORBIDDEN }, SOURCE_ERROR));
      return null;
    }
  }

  // S'arrête au premier refus : inutile d'insister auprès de l'API quand la file n'accepte plus rien.
  async function enqueueEach(uris) {
    let added = 0;
    try {
      for (const uri of uris) {
        await sendWithFallback(post, PATH_QUEUE, { uri }, { uri });
        added += 1;
        await pause(QUEUE_GAP_MS);
      }
    } catch (error) {
      if (added === 0) throw error;
      log(`ajout à la file interrompu : ${statusOf(error)}`);
      toast(`File d’attente : ${added} sur ${uris.length} titres ajoutés, Spotify a refusé la suite.`);
      return null;
    }
    return added;
  }

  const actions = {
    navigate,
    play: (contextUri) => player.play({ contextUri }).catch(report),
    shuffle: (contextUri, total) => shufflePlay(contextUri, total).catch(report),
    playLiked: (shuffle) => playLiked(shuffle).catch(report),

    async startRadio(track) {
      if (radioLoading) return;
      radioLoading = true;
      notify(RADIO_LOADING);
      try {
        const uris = await radioFor(track);
        await player.play({ uris });
        notify(`Radio lancée : ${uris.length} titres`);
        actions.navigate({ name: 'radio' });
        queueChanges.emit();
      } catch (error) {
        fail('radio', error, RADIO_ERROR);
      } finally {
        radioLoading = false;
      }
    },

    async enqueue(uri) {
      try {
        await sendWithFallback(post, PATH_QUEUE, { uri }, { uri });
        notify('Ajouté à la file d’attente');
        queueChanges.emit();
      } catch (error) {
        fail('ajout à la file', error, explain(error, { [STATUS_NOT_FOUND]: QUEUE_NO_DEVICE, [STATUS_FORBIDDEN]: QUEUE_FORBIDDEN }, QUEUE_ERROR));
      }
    },

    enqueueAll: (kind, id) => bulk(async () => {
      const source = await readSource(kind, id, QUEUE_BULK_MAX);
      if (!source) return;
      notify(`Ajout de ${countTitles(source.uris.length)} à la file d’attente…`);
      try {
        const added = await enqueueEach(source.uris);
        if (added !== null) notify(source.truncated ? `${added} premiers titres ajoutés à la file (plafond par ajout)` : `${countTitles(added)} dans la file d’attente`);
      } catch (error) {
        fail('ajout à la file', error, explain(error, { [STATUS_NOT_FOUND]: QUEUE_NO_DEVICE, [STATUS_FORBIDDEN]: QUEUE_FORBIDDEN }, QUEUE_ERROR));
      }
      queueChanges.emit();
    }),

    // Ne relit que les likes récents : un titre liké ailleurs (téléphone) qui manquait apparaît sans tout reparcourir.
    async refreshLiked() {
      const result = await request('liked_refresh');
      if (!Number.isFinite(result?.added)) {
        fail('actualisation des titres likés', { status: result?.status }, LIKED_ERROR);
        return;
      }
      forgetLikedLibrary();
      likedTotals.emit(result.total);
      notify(result.added ? `${countTitles(result.added)} ajouté${result.added > 1 ? 's' : ''} aux ${LIKED_NAME}` : `${LIKED_NAME} déjà à jour`);
      if (currentRoute()?.name === 'liked') reload();
    },

    // Renvoie true si le changement a eu lieu.
    async changeLiked(uri, liked) {
      try {
        if (await setSaved(uri, liked) === 'pending') notify(pendingNotice(liked));
        else if (liked) notify(`Ajouté aux ${LIKED_NAME}`);
        else notifyUndo(`Retiré des ${LIKED_NAME}`, () => actions.changeLiked(uri, true));
        return true;
      } catch (error) {
        fail('mise à jour des likes', error, explain(error, {}, LIKED_ERROR));
        return false;
      }
    },

    async toggleLiked(track) {
      const { uri } = describeTrack(track);
      if (!uri) return;
      try {
        await actions.changeLiked(uri, !(await isLiked(uri)));
      } catch (error) {
        fail('lecture du like', error, explain(error, {}, LIKED_ERROR));
      }
    },

    // Renvoie true si le changement a eu lieu. Supprimer une playlist à soi demande une confirmation.
    async changeSaved(kind, entity, saved) {
      const id = entityId(entity);
      const known = kind === 'playlist' ? knownPlaylist(id) ?? entity : entity;
      if (kind === 'playlist' && !saved && isOwnPlaylist(known)) {
        const confirmed = await openDialog({
          title: `Supprimer ${quoted(playlistLabel(known))} ?`,
          message: 'Tu es propriétaire de cette playlist : elle disparaîtra de ta bibliothèque.',
          confirmLabel: 'Supprimer',
          danger: true,
        });
        if (!confirmed) return false;
      }
      try {
        await setSaved(`spotify:${kind}:${id}`, saved);
      } catch (error) {
        fail('mise à jour de la bibliothèque', error, explain(error, {}, LIBRARY_ERROR));
        return false;
      }
      if (kind === 'playlist' && saved) rememberPlaylist(known);
      if (kind === 'playlist' && !saved) forgetPlaylist(id);
      if (kind === 'artist') changeFollowed({ ...entity, id }, saved);
      const labels = LIBRARY_LABELS[kind];
      notify(saved ? labels?.added ?? 'Ajouté à la bibliothèque' : labels?.removed ?? 'Retiré de la bibliothèque');
      return true;
    },

    // Renvoie true si le titre est dans la playlist à la fin de l'appel.
    async addToPlaylist(playlist, uri) {
      const key = `${playlist.id} ${uri}`;
      if (adding.has(key)) return false;
      adding.add(key);
      try {
        if (await playlistContains(playlist.id, uri)) {
          placeTrack(uri, playlist.id, true);
          notify(`Déjà dans ${quoted(playlistLabel(playlist))}`);
          return true;
        }
        await post(`/v1/playlists/${playlist.id}/items`, { body: { uris: [uri] } });
        placeTrack(uri, playlist.id, true);
        notify(`Ajouté à ${quoted(playlistLabel(playlist))}`);
        return true;
      } catch (error) {
        fail('ajout à une playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, PLAYLIST_ERROR));
        return false;
      } finally {
        adding.delete(key);
      }
    },

    copyAll: (kind, id, target) => bulk(async () => {
      const source = await readSource(kind, id, COPY_MAX);
      if (!source) return;
      try {
        for (let start = 0; start < source.uris.length; start += ADD_BATCH) {
          await post(`/v1/playlists/${target.id}/items`, { body: { uris: source.uris.slice(start, start + ADD_BATCH) } });
        }
        const count = countTitles(source.uris.length);
        notify(source.truncated ? `${count} ajoutés à ${quoted(playlistLabel(target))} (plafond)` : `${count} ajoutés à ${quoted(playlistLabel(target))}`);
      } catch (error) {
        fail('copie vers une playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, PLAYLIST_ERROR));
      }
    }),

    // « fill » reçoit la playlist créée pour y verser des titres ; sans lui, la playlist vide est ouverte.
    async createPlaylist(fill = null) {
      const details = await askPlaylistDetails(NEW_PLAYLIST, 'Créer', { name: NEW_PLAYLIST, description: '' });
      if (!details) return;
      let playlist;
      try {
        const body = { name: details.name, public: false };
        if (details.description) body.description = details.description;
        playlist = await post(PATH_CREATE_PLAYLIST, { body });
      } catch (error) {
        fail('création de playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, CREATE_ERROR));
        return;
      }
      if (!entityId(playlist)) {
        fail('création de playlist', new Error('réponse sans identifiant'), CREATE_ERROR);
        return;
      }
      rememberPlaylist(playlist);
      if (fill) {
        await fill(playlist);
        return;
      }
      notify('Playlist créée');
      navigate({ name: 'playlist', id: playlist.id });
    },

    async editPlaylist(playlist, { title = 'Modifier la playlist', description = playlist.description ?? '' } = {}) {
      const details = await askPlaylistDetails(title, 'Enregistrer', { name: playlist.name ?? '', description });
      if (!details) return;
      try {
        // Une description vide est refusée par Spotify : elle n'est envoyée que remplie.
        const body = details.description ? details : { name: details.name };
        await put(`/v1/playlists/${playlist.id}`, { body });
        patchPlaylist(playlist.id, body);
        notify('Playlist mise à jour');
        const route = currentRoute();
        if (route?.name === 'playlist' && route.id === playlist.id) reload();
      } catch (error) {
        fail('modification de playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, EDIT_ERROR));
      }
    },

    archivePlaylist(playlist, archived) {
      setArchived(playlist, archived);
      notify(archived ? `${quoted(playlistLabel(playlist))} archivée : elle reste dans Archives` : `${quoted(playlistLabel(playlist))} revient dans la barre latérale`);
      if (currentRoute()?.name === 'archives') reload();
    },

    // Rien n'est écrit sans validation : la description proposée s'ouvre dans la fenêtre de modification.
    async describePlaylist(playlist) {
      notify('Analyse de la playlist…');
      try {
        const description = await describePlaylist(playlist.id);
        if (!description) {
          notify('Playlist vide : rien à décrire');
          return;
        }
        await actions.editPlaylist(playlist, { title: 'Description proposée', description });
      } catch (error) {
        fail('description de playlist', error, 'Impossible d’analyser cette playlist.');
      }
    },

    async repairPlaylist(playlist) {
      notify('Recherche des titres indisponibles…');
      try {
        const missing = await unavailableTracks(playlist.id);
        if (!missing.length) {
          notify('Tous les titres de cette playlist sont jouables');
          return;
        }
        const found = [];
        for (const entry of missing) found.push({ entry, replacement: await playableVersion(entry.track).catch(() => null) });
        await repairDialog(playlist, found);
      } catch (error) {
        fail('titres indisponibles', error, 'Impossible de lire cette playlist.');
      }
    },

    async setPlaylistPublic(playlist, isPublic) {
      try {
        await put(`/v1/playlists/${playlist.id}`, { body: { public: isPublic } });
        patchPlaylist(playlist.id, { public: isPublic });
        notify(isPublic ? 'Playlist rendue publique' : 'Playlist rendue privée');
        const route = currentRoute();
        if (route?.name === 'playlist' && route.id === playlist.id) reload();
      } catch (error) {
        fail('visibilité de playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, VISIBILITY_ERROR));
      }
    },

    async createSmart(forgotten) {
      const rules = forgotten ? forgottenRules() : { ...forgottenRules(), forgotten: false, order: 'added', limit: 100 };
      const form = rulesForm(rules);
      const values = await openDialog({
        title: forgotten ? FORGOTTEN_NAME : 'Playlist intelligente',
        message: forgotten
          ? 'Des titres likés depuis plus de deux mois, que tu n’as pas écoutés depuis trois mois, sur SpotiRust ou sur ListenBrainz. Renouvelés chaque jour.'
          : 'Choisis les règles : la playlist se remplit avec tes titres likés qui les respectent, et se remet à jour chaque jour.',
        fields: [{ name: 'name', label: 'Nom', value: forgotten ? FORGOTTEN_NAME : 'Ma playlist intelligente', required: true, maxLength: MAX_PLAYLIST_NAME }],
        body: form.node,
        confirmLabel: 'Créer',
      });
      if (!values) return;
      const chosen = form.read();
      let playlist;
      try {
        playlist = await post(PATH_CREATE_PLAYLIST, { body: { name: values.name, public: false, description: SMART_DESCRIPTION } });
      } catch (error) {
        fail('création de playlist intelligente', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, CREATE_ERROR));
        return;
      }
      if (!entityId(playlist)) {
        fail('création de playlist intelligente', new Error('réponse sans identifiant'), CREATE_ERROR);
        return;
      }
      rememberPlaylist(playlist);
      const filling = fillSmart(playlist.id, chosen);
      navigate({ name: 'playlist', id: playlist.id });
      try {
        const count = await filling;
        notify(count ? `${countTitles(count)} dans ${quoted(values.name)}` : 'Aucun titre liké ne respecte ces règles pour l’instant');
      } catch (error) {
        fail('remplissage de playlist intelligente', error, explain(error, {}, SMART_ERROR));
      }
    },

    // Ouvre la playlist dès sa création : son remplissage s'y affiche.
    async buildMix(kind) {
      notify('Préparation de la playlist…');
      try {
        const { count } = await buildMix(kind, (id) => navigate({ name: 'playlist', id }));
        notify(count ? `${countTitles(count)} dans la playlist` : 'Rien de neuf trouvé pour l’instant');
      } catch (error) {
        fail(`playlist ${kind}`, error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, CREATE_ERROR));
      }
    },

    async refreshSmart(playlist, rules = null) {
      const entry = smartOf(playlist.id);
      if (!entry) return;
      const filling = fillSmart(playlist.id, rules ?? entry.rules);
      const route = currentRoute();
      if (route?.name === 'playlist' && route.id === playlist.id) reload();
      try {
        const count = await filling;
        notify(`${countTitles(count)} dans ${quoted(playlistLabel(playlist))}`);
      } catch (error) {
        fail('mise à jour de playlist intelligente', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, SMART_ERROR));
      }
    },

    async editSmart(playlist) {
      const entry = smartOf(playlist.id);
      if (!entry) return;
      const form = rulesForm(entry.rules);
      const confirmed = await openDialog({ title: 'Règles de la playlist', body: form.node, confirmLabel: 'Appliquer' });
      if (confirmed) await actions.refreshSmart(playlist, form.read());
    },

    stopSmart(playlist) {
      forgetSmart(playlist.id);
      notify('La playlist ne sera plus mise à jour : son contenu reste tel quel');
    },

    async exportPlaylist(playlist) {
      notify('Export en préparation…');
      try {
        const { file, count } = await exportPlaylist(playlist);
        notify(`${countTitles(count)} exportés dans Téléchargements : ${file}`);
      } catch (error) {
        fail('export de playlist', error, error.message ?? EXPORT_ERROR);
      }
    },

    // Ajoute les titres d'un CSV exporté par SpotiRust (ou de tout fichier texte avec des liens Spotify).
    async importPlaylist(playlist) {
      const file = await chooseFile('.csv,.txt,text/csv,text/plain');
      if (!file) return;
      try {
        if (file.size > IMPORT_MAX_BYTES) throw new Error('Fichier trop lourd (5 Mo au plus).');
        const uris = tracksInText(await file.text());
        if (uris.length === 0) throw new Error('Aucun titre Spotify trouvé dans ce fichier.');
        const confirmed = await openDialog({
          title: `Importer ${countTitles(uris.length)} ?`,
          message: 'Ceux qui ne sont pas encore dans la playlist sont ajoutés à la fin. Le contenu actuel est gardé comme version.',
          confirmLabel: 'Importer',
        });
        if (!confirmed) return;
        notify('Import en cours…');
        const { added, skipped } = await importTracks(playlist, uris);
        notify(added ? `${countTitles(added)} ajoutés${skipped ? `, ${skipped} déjà présents` : ''}` : 'Tous ces titres sont déjà dans la playlist');
        const route = currentRoute();
        if (added && route?.name === 'playlist' && route.id === playlist.id) reload();
      } catch (error) {
        fail('import de playlist', error, error.message ?? 'Import impossible.');
      }
    },

    async restoreVersion(playlist, version) {
      const confirmed = await openDialog({
        title: `Revenir à la version du ${versionLabel(version)} ?`,
        message: 'Le contenu actuel est gardé comme version : tu pourras y revenir.',
        confirmLabel: 'Restaurer',
      });
      if (!confirmed) return;
      try {
        await restoreVersion(playlist, version);
        notify('Version restaurée');
        const route = currentRoute();
        if (route?.name === 'playlist' && route.id === playlist.id) reload();
      } catch (error) {
        fail('restauration de playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, RESTORE_ERROR));
      }
    },

    // Renvoie true si le titre a été retiré.
    async removeFromPlaylist(playlistId, uri, onRemoved = null) {
      const name = knownPlaylist(playlistId)?.name;
      await snapshotBefore(playlistId, name);
      try {
        await del(`/v1/playlists/${playlistId}/items`, { body: { items: [{ uri }] } });
        placeTrack(uri, playlistId, false);
        onRemoved?.(uri);
        notify(name ? `Retiré de ${quoted(name)}` : 'Retiré de la playlist');
        const route = currentRoute();
        if (!onRemoved && route?.name === 'playlist' && route.id === playlistId) reload();
        return true;
      } catch (error) {
        fail('retrait d’un titre', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, REMOVE_ERROR));
        return false;
      }
    },

    async copyText(text, done) {
      try {
        await writeClipboard(text);
        notify(done);
      } catch (error) {
        fail('copie', error, COPY_ERROR);
      }
    },

    // Une playlist hors bibliothèque (Spotify, d'un ami…) entre dans la liste en s'épinglant, et en sort en se désépinglant.
    togglePin(id, name = null) {
      try {
        const outside = name !== null && !isLibraryPlaylist(id);
        if (outside && !isSidebarPinned(id)) {
          pinPlaylist(id);
          renamePinned(id, name);
        }
        const pinned = toggleSidebarPin(id);
        if (outside && !pinned) unpinPlaylist(id);
        sidebarPinChanges.emit();
        notify(pinned ? 'Épinglé en haut de la liste' : 'Désépinglé');
      } catch (error) {
        report(error);
      }
    },

    // Les vignettes déjà affichées dans la vue ne se redessinent pas seules : la vue est rechargée, la barre latérale suit le signal de la bibliothèque.
    async changeThumb(playlist) {
      const canUpload = isOwnPlaylist(playlist) || isOwnPlaylist(knownPlaylist(playlist.id));
      const choice = await pickThumbStyle(playlist, { canUpload });
      if (!choice) return;
      const { pref, upload } = choice;
      try {
        writeThumbStyle(playlist.id, pref.style === 'original' && pref.base === 'cover' ? null : pref);
        notify('Miniature mise à jour');
        reload();
      } catch (error) {
        report(error);
        return;
      }
      log(`miniature : envoi sur Spotify ${upload ? 'demandé' : canUpload ? 'décoché' : 'impossible, playlist d’un autre compte'}`);
      if (!upload) return;
      try {
        await put(`/v1/playlists/${playlist.id}/images`, { body: await coverUpload(playlist, pref) });
        notify('Pochette envoyée sur Spotify');
        log('miniature : pochette acceptée par Spotify');
      } catch (error) {
        log(`miniature : envoi refusé (${error.status ?? error.name} ${error.message})`);
        // Une session ouverte avant l'ajout de cette autorisation ne peut pas envoyer d'image.
        if (error.status === STATUS_FORBIDDEN || error.status === STATUS_UNAUTHORIZED) notify('Spotify refuse l’envoi : déconnecte-toi puis reconnecte-toi pour autoriser les pochettes.');
        else report(error);
      }
    },

    // Retire une playlist Spotify épinglée ; l'accueil, qui les affiche aussi, est rechargé s'il est ouvert.
    unpin(id) {
      unpinPlaylist(id);
      notify('Playlist retirée');
      if (currentRoute()?.name === 'home') reload();
    },

    // Les erreurs des dossiers sont déjà rédigées pour l'utilisateur.
    moveTo(itemId, folder) {
      try {
        moveToFolder(itemId, folder?.id ?? null);
        notify(folder ? `Rangée dans ${quoted(folder.name)}` : 'Sortie du dossier');
      } catch (error) {
        report(error);
      }
    },

    async newFolder(itemId = null) {
      const values = await askFolderName(NEW_FOLDER, 'Créer', NEW_FOLDER);
      if (!values) return;
      try {
        const folder = createFolder(values.name);
        if (itemId) moveToFolder(itemId, folder.id);
        notify(itemId ? `Rangée dans ${quoted(folder.name)}` : 'Dossier créé');
      } catch (error) {
        report(error);
      }
    },

    async renameFolder(folder) {
      const values = await askFolderName('Renommer le dossier', 'Renommer', folder.name);
      if (!values) return;
      try {
        renameFolder(folder.id, values.name);
      } catch (error) {
        report(error);
      }
    },

    removeFolder(folder) {
      try {
        deleteFolder(folder.id);
        notify('Dossier supprimé, ses playlists restent dans la liste');
      } catch (error) {
        report(error);
      }
    },
  };
  return actions;
}

const PLAYLIST_CONTEXT = /^spotify:playlist:([0-9A-Za-z]{22})$/;

async function editableTargets(toItem, exceptId = null) {
  let playlists;
  try {
    playlists = (await loadEditablePlaylists()).filter((playlist) => playlist.id !== exceptId);
  } catch (error) {
    log(`playlists modifiables indisponibles : ${statusOf(error)}`);
    return [{ label: PLAYLISTS_UNAVAILABLE, disabled: true }];
  }
  return playlists.length ? playlists.map(toItem) : [{ label: NO_EDITABLE_PLAYLIST, disabled: true }];
}

// Sous-menu d'ajout : « Nouvelle playlist » en tête, puis les playlists modifiables.
function addItem(label, { fill, toItem, exceptId = null, disabled = false }, actions) {
  const item = { label, icon: 'playlistAdd', shortcut: 'P', disabled };
  if (!disabled) {
    item.children = async () => [
      { label: NEW_PLAYLIST, icon: 'plus', onSelect: () => actions.createPlaylist(fill) },
      SEPARATOR,
      ...await editableTargets(toItem, exceptId),
    ];
  }
  return item;
}

// Entrée dont l'état vient de la bibliothèque : grisée le temps de la réponse.
function savedItem(uri, labels, change) {
  const resolved = (saved) => ({
    label: saved ? labels.remove : labels.add,
    icon: saved ? 'checkCircle' : 'plusCircle',
    disabled: false,
    onSelect: () => change(!saved),
  });
  const item = { label: labels.add, icon: 'plusCircle', shortcut: 'L', disabled: true };
  if (uri) {
    item.refresh = () => isLiked(uri).then(resolved, (error) => {
      log(`état de la bibliothèque indisponible : ${statusOf(error)}`);
      return resolved(false);
    });
  }
  return item;
}

function artistItem(artists, actions) {
  const open = (artist) => () => actions.navigate({ name: 'artist', id: artist.id });
  const item = { label: 'Aller à l’artiste', icon: 'user', disabled: artists.length === 0 };
  if (artists.length === 1) item.onSelect = open(artists[0]);
  if (artists.length > 1) item.children = artists.map((artist) => ({ label: artist.name, icon: 'user', onSelect: open(artist) }));
  return item;
}

function shareItem(kind, id, actions) {
  if (!id) return { label: 'Partager', icon: 'share', shortcut: 'S', disabled: true };
  return {
    label: 'Partager',
    icon: 'share',
    shortcut: 'S',
    children: [
      { label: 'Copier le lien', icon: 'link', onSelect: () => actions.copyText(`${OPEN_URL}/${kind}/${id}`, 'Lien copié') },
      { label: 'Copier l’URI Spotify', icon: 'copy', onSelect: () => actions.copyText(`spotify:${kind}:${id}`, 'URI Spotify copié') },
    ],
  };
}

const MENU_THUMB = 24;
const thumbOf = (playlist) => () => playlistCover(playlist, MENU_THUMB, 'cover menu-thumb');

// « context » décrit la playlist ouverte quand elle est modifiable : { playlistId, onRemoved }.
function trackItems(track, actions, context) {
  const { id, uri, playable, albumId, artists } = describeTrack(track);
  return [
    { label: 'Ajouter à la file d’attente', icon: 'queueAdd', shortcut: 'Q', disabled: !playable, onSelect: () => actions.enqueue(uri) },
    addItem('Ajouter à une playlist', {
      disabled: !uri,
      exceptId: context?.playlistId,
      fill: (playlist) => actions.addToPlaylist(playlist, uri),
      toItem: (playlist) => ({ label: playlistLabel(playlist), thumb: thumbOf(playlist), onSelect: () => actions.addToPlaylist(playlist, uri) }),
    }, actions),
    savedItem(uri, { add: LIKE_LABEL, remove: UNLIKE_LABEL }, (liked) => actions.changeLiked(uri, liked)),
    ...(context && uri ? [{ label: 'Retirer de cette playlist', icon: 'trash', onSelect: () => actions.removeFromPlaylist(context.playlistId, uri, context.onRemoved) }] : []),
    SEPARATOR,
    artistItem(artists, actions),
    { label: 'Aller à l’album', icon: 'disc', disabled: !albumId, onSelect: () => actions.navigate({ name: 'album', id: albumId }) },
    { label: 'Aller à la radio', icon: 'radio', disabled: !playable, onSelect: () => actions.startRadio(track) },
    SEPARATOR,
    excludeItem(track, uri),
    shareItem('track', id, actions),
    SEPARATOR,
    sleepTimerItem(),
  ];
}

function excludeItem(track, uri) {
  const excluded = isExcluded(uri);
  return {
    label: excluded ? 'Remettre dans mes recommandations' : 'Exclure de mes recommandations',
    icon: 'eyeOff',
    disabled: !uri?.startsWith('spotify:track:'),
    async onSelect() {
      const heard = await setExcluded(track, !excluded);
      notify(excluded ? 'Titre remis dans tes recommandations' : `Titre exclu de tes recommandations${heard ? ', ListenBrainz prévenu' : ''}`);
    },
  };
}

function pinItem(id, actions, name = null) {
  const pinned = isSidebarPinned(id);
  return { label: pinned ? 'Désépingler' : 'Épingler', icon: pinned ? 'pinFilled' : 'pin', onSelect: () => actions.togglePin(id, name) };
}

const thumbItem = (playlist, actions) => ({ label: 'Changer la miniature…', icon: 'image', onSelect: () => actions.changeThumb(playlist) });

function folderItem(itemId, actions) {
  const current = folderOf(itemId);
  const folders = readFolders().map((folder) => ({
    label: folder.name,
    icon: 'folder',
    checked: folder.id === current?.id,
    onSelect: () => actions.moveTo(itemId, folder),
  }));
  return {
    label: 'Déplacer vers le dossier',
    icon: 'folder',
    children: [
      ...folders,
      ...(folders.length ? [SEPARATOR] : []),
      ...(current ? [{ label: 'Retirer du dossier', icon: 'close', onSelect: () => actions.moveTo(itemId, null) }] : []),
      { label: `${NEW_FOLDER}…`, icon: 'plus', onSelect: () => actions.newFolder(itemId) },
    ],
  };
}

function libraryItem(playlist, inLibrary, actions) {
  if (!inLibrary) return { label: LIBRARY_ADD_LABEL, icon: 'plusCircle', shortcut: 'L', onSelect: () => actions.changeSaved('playlist', playlist, true) };
  return { label: LIBRARY_REMOVE_LABEL, icon: isOwnPlaylist(playlist) ? 'trash' : 'checkCircle', shortcut: 'L', onSelect: () => actions.changeSaved('playlist', playlist, false) };
}

function playlistItems(entity, actions) {
  const id = entityId(entity);
  if (!id) return null;
  const playlist = knownPlaylist(id) ?? entity;
  const uri = `spotify:playlist:${id}`;
  const total = playlist.items?.total ?? playlist.tracks?.total ?? null;
  const inLibrary = isLibraryPlaylist(id);
  return [
    { label: 'Lire', icon: 'play', onSelect: () => actions.play(uri) },
    { label: 'Lecture aléatoire', icon: 'shuffle', onSelect: () => actions.shuffle(uri, total) },
    SEPARATOR,
    { label: 'Ajouter à la file d’attente', icon: 'queueAdd', shortcut: 'Q', onSelect: () => actions.enqueueAll('playlist', id) },
    addItem('Ajouter à une autre playlist', {
      exceptId: id,
      fill: (target) => actions.copyAll('playlist', id, target),
      toItem: (target) => ({ label: playlistLabel(target), thumb: thumbOf(target), onSelect: () => actions.copyAll('playlist', id, target) }),
    }, actions),
    SEPARATOR,
    ...(isOwnPlaylist(playlist) ? [
      { label: 'Modifier les détails', icon: 'edit', onSelect: () => actions.editPlaylist(playlist) },
      { label: 'Écrire la description', icon: 'sparkle', onSelect: () => actions.describePlaylist(playlist) },
      { label: 'Titres indisponibles…', icon: 'refresh', onSelect: () => actions.repairPlaylist(playlist) },
      ...visibilityItems(playlist, actions),
    ] : []),
    ...(mixKindOf(id) ? [{ label: 'Refaire maintenant', icon: 'refresh', onSelect: () => actions.buildMix(mixKindOf(id)) }] : []),
    ...(smartOf(id) ? [
      { label: 'Mettre à jour maintenant', icon: 'refresh', onSelect: () => actions.refreshSmart(playlist) },
      { label: 'Modifier les règles', icon: 'sliders', onSelect: () => actions.editSmart(playlist) },
      { label: 'Ne plus mettre à jour', icon: 'close', onSelect: () => actions.stopSmart(playlist) },
    ] : []),
    thumbItem({ id, name: playlist.name, images: playlist.images }, actions),
    libraryItem(playlist, inLibrary, actions),
    isArchived(id)
      ? { label: 'Désarchiver', icon: 'archive', onSelect: () => actions.archivePlaylist(playlist, false) }
      : { label: 'Archiver', icon: 'archive', onSelect: () => actions.archivePlaylist(playlist, true) },
    pinItem(id, actions, playlist.name ?? ''),
    // Les dossiers ne rangent que la bibliothèque.
    ...(inLibrary ? [folderItem(id, actions)] : []),
    SEPARATOR,
    shareItem('playlist', id, actions),
    backupItem(playlist, actions),
    SEPARATOR,
    sleepTimerItem(),
  ];
}

function backupItem(playlist, actions) {
  const editable = isEditablePlaylist(playlist);
  return {
    label: 'Sauvegarde',
    icon: 'download',
    children: [
      { label: 'Exporter en CSV', icon: 'download', onSelect: () => actions.exportPlaylist(playlist) },
      ...(editable ? [
        { label: 'Importer un CSV…', icon: 'plus', onSelect: () => actions.importPlaylist(playlist) },
        versionsItem(playlist, actions),
      ] : []),
    ],
  };
}

// Fenêtre de choix de fichier de macOS ; null si elle est fermée sans choix.
function chooseFile(accept) {
  return new Promise((resolve) => {
    const input = el('input', { attrs: { type: 'file', accept, hidden: true } });
    input.addEventListener('change', () => {
      resolve(input.files?.[0] ?? null);
      input.remove();
    });
    input.addEventListener('cancel', () => {
      resolve(null);
      input.remove();
    });
    document.body.append(input);
    input.click();
  });
}

function versionsItem(playlist, actions) {
  return {
    label: 'Restaurer une version',
    icon: 'reset',
    children: async () => {
      const versions = await readVersions(playlist.id);
      if (versions.length === 0) return [{ label: 'Aucune version gardée pour l’instant', disabled: true }];
      return [
        { heading: 'Gardées avant chaque modification' },
        ...versions.map((version) => ({ label: versionLabel(version), icon: 'reset', onSelect: () => actions.restoreVersion(playlist, version) })),
      ];
    },
  };
}

// Spotify refuse qu'une playlist collaborative soit publique : l'option n'est pas proposée.
function visibilityItems(playlist, actions) {
  if (playlist.collaborative) return [];
  return [playlist.public === false
    ? { label: 'Rendre publique', icon: 'globe', onSelect: () => actions.setPlaylistPublic(playlist, true) }
    : { label: 'Rendre privée', icon: 'lock', onSelect: () => actions.setPlaylistPublic(playlist, false) }];
}

// Playlist générée par Spotify, épinglée dans la barre latérale : l'API n'en laisse lire ni le détail ni le contenu.
function pinnedItems(pin, actions) {
  const id = entityId(pin);
  if (!id) return null;
  const uri = `spotify:playlist:${id}`;
  return [
    { label: 'Lire', icon: 'play', onSelect: () => actions.play(uri) },
    { label: 'Lecture aléatoire', icon: 'shuffle', onSelect: () => actions.shuffle(uri, null) },
    SEPARATOR,
    thumbItem({ id, name: pin.name, images: pin.images }, actions),
    // Sans nom : épingler ou désépingler la garde dans la liste, seul « Retirer » l'en sort.
    pinItem(id, actions),
    { label: 'Retirer', icon: 'close', onSelect: () => actions.unpin(id) },
    shareItem('playlist', id, actions),
  ];
}

const likedListItems = (actions) => [
  { label: 'Lire', icon: 'play', onSelect: () => actions.playLiked(false) },
  { label: 'Lecture aléatoire', icon: 'shuffle', onSelect: () => actions.playLiked(true) },
  { label: 'Actualiser', icon: 'refresh', onSelect: () => actions.refreshLiked() },
  SEPARATOR,
  pinItem(LIKED_ID, actions),
  folderItem(LIKED_ID, actions),
  thumbItem({ id: LIKED_ID, name: LIKED_NAME, images: null }, actions),
  SEPARATOR,
  sleepTimerItem(),
];

function albumItems(album, actions) {
  const id = entityId(album);
  if (!id) return null;
  const uri = `spotify:album:${id}`;
  const artists = (album.artists ?? []).map((artist) => ({ id: entityId(artist), name: artist.name })).filter((artist) => artist.id);
  return [
    { label: 'Lire', icon: 'play', onSelect: () => actions.play(uri) },
    { label: 'Ouvrir', icon: 'disc', onSelect: () => actions.navigate({ name: 'album', id }) },
    SEPARATOR,
    { label: 'Ajouter à la file d’attente', icon: 'queueAdd', shortcut: 'Q', onSelect: () => actions.enqueueAll('album', id) },
    addItem('Ajouter à une playlist', {
      fill: (target) => actions.copyAll('album', id, target),
      toItem: (target) => ({ label: playlistLabel(target), thumb: thumbOf(target), onSelect: () => actions.copyAll('album', id, target) }),
    }, actions),
    savedItem(uri, { add: LIBRARY_ADD_LABEL, remove: LIBRARY_REMOVE_LABEL }, (saved) => actions.changeSaved('album', album, saved)),
    SEPARATOR,
    artistItem(artists, actions),
    shareItem('album', id, actions),
  ];
}

function artistItems(artist, actions) {
  const id = entityId(artist);
  if (!id) return null;
  const uri = `spotify:artist:${id}`;
  return [
    { label: 'Lire', icon: 'play', onSelect: () => actions.play(uri) },
    { label: 'Ouvrir', icon: 'user', onSelect: () => actions.navigate({ name: 'artist', id }) },
    SEPARATOR,
    savedItem(uri, LIBRARY_LABELS.artist, (saved) => actions.changeSaved('artist', artist, saved)),
    pinItem(`artist:${id}`, actions),
    shareItem('artist', id, actions),
  ];
}

function showItems(show, actions) {
  const id = entityId(show);
  if (!id) return null;
  const uri = `spotify:show:${id}`;
  return [
    { label: 'Lire', icon: 'play', onSelect: () => actions.play(uri) },
    { label: 'Ouvrir', icon: 'podcast', onSelect: () => actions.navigate({ name: 'show', id }) },
    SEPARATOR,
    savedItem(uri, LIBRARY_LABELS.show, (saved) => actions.changeSaved('show', show, saved)),
    shareItem('show', id, actions),
  ];
}

function folderIconItem(folder) {
  const choose = (name) => {
    try {
      setFolderIcon(folder.id, name);
    } catch (error) {
      notify(error.message);
    }
  };
  return {
    label: 'Changer l’icône',
    icon: folder.icon ?? 'folder',
    children: [
      { label: 'Dossier', icon: 'folder', checked: !folder.icon, onSelect: () => choose(null) },
      SEPARATOR,
      ...FOLDER_ICONS.map(([name, label]) => ({ label, icon: name, checked: folder.icon === name, onSelect: () => choose(name) })),
    ],
  };
}

const folderItems = (folder, actions) => [
  { label: 'Renommer', icon: 'edit', onSelect: () => actions.renameFolder(folder) },
  folderIconItem(folder),
  { label: 'Supprimer le dossier', icon: 'trash', onSelect: () => actions.removeFolder(folder) },
];

const createItems = (actions) => [
  { label: NEW_PLAYLIST, icon: 'playlistAdd', onSelect: () => actions.createPlaylist() },
  { label: 'Playlist intelligente', icon: 'sparkle', onSelect: () => actions.createSmart(false) },
  { label: FORGOTTEN_NAME, icon: 'reset', onSelect: () => actions.createSmart(true) },
  { label: NEW_FOLDER, icon: 'folder', onSelect: () => actions.newFolder() },
  { separator: true },
  { label: 'Rewind Machine', icon: 'clock', onSelect: () => actions.navigate({ name: 'rewind' }) },
];

function saveTarget(playlist, uri, actions) {
  let added = isPlaced(uri, playlist.id);
  return {
    label: playlistLabel(playlist),
    thumb: thumbOf(playlist),
    checked: added,
    keepOpen: true,
    searchable: true,
    // Recliquer une liste cochée retire le titre, comme une case à cocher.
    async onSelect() {
      if (added) added = !(await actions.removeFromPlaylist(playlist.id, uri));
      else added = await actions.addToPlaylist(playlist, uri);
      return { checked: added };
    },
  };
}

function isMenuKey(event) {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
}

// Le menu natif de WebKit est remplacé sur l'élément, y compris quand il n'y a rien à proposer.
function attach(node, label, getItems) {
  const open = (point) => {
    const items = getItems();
    if (items) openMenu(items, { label, point, origin: node.tabIndex >= 0 ? node : null });
  };
  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    open({ x: event.clientX, y: event.clientY });
  });
  node.addEventListener('keydown', (event) => {
    if (!isMenuKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const box = node.getBoundingClientRect();
    open({ x: box.left + KEYBOARD_MENU_INSET, y: box.bottom - KEYBOARD_MENU_INSET });
  });
}

function toggleAnchored(anchor, label, items) {
  if (isMenuAnchoredTo(anchor)) closeMenus();
  else if (items) openMenu(items, { label, anchor, below: true });
}

export function createMenus(host) {
  const actions = createActions(host);
  let savePanelLoading = false;
  const itemsFor = {
    track: (entity) => trackItems(entity, actions),
    playlist: (entity) => playlistItems(entity, actions),
    album: (entity) => albumItems(entity, actions),
    artist: (entity) => artistItems(entity, actions),
    show: (entity) => showItems(entity, actions),
  };

  async function toggleSavePanel(anchor, track, { liked: startLiked = true } = {}) {
    if (isMenuAnchoredTo(anchor)) {
      closeMenus();
      return;
    }
    const { uri } = describeTrack(track);
    if (!uri || savePanelLoading) return;
    savePanelLoading = true;
    const targets = await editableTargets((playlist) => saveTarget(playlist, uri, actions));
    savePanelLoading = false;
    let liked = startLiked;
    // Les titres likés sont une liste comme les autres : en haut s'il y est déjà, sinon parmi celles où l'ajouter.
    const likedItem = {
      label: LIKED_NAME,
      searchable: true,
      thumb: thumbOf({ id: LIKED_ID, name: LIKED_NAME }),
      checked: liked,
      keepOpen: true,
      async onSelect() {
        if (await actions.changeLiked(uri, !liked)) liked = !liked;
        return { checked: liked };
      },
    };
    const saved = [...(liked ? [likedItem] : []), ...targets.filter((item) => item.checked)];
    openMenu([
      { search: 'Rechercher une playlist' },
      ...(saved.length ? [{ heading: 'Enregistré dans' }, ...saved, SEPARATOR] : []),
      { heading: 'Ajouter à une playlist' },
      { label: NEW_PLAYLIST, icon: 'plus', onSelect: () => actions.createPlaylist((playlist) => actions.addToPlaylist(playlist, uri)) },
      ...(liked ? [] : [likedItem]),
      ...targets.filter((item) => !item.checked),
    ], { label: SAVE_PANEL_LABEL, anchor });
  }

  async function like(button, uri) {
    button.dataset.busy = 'true';
    showSaved(button, true);
    try {
      if (await setSaved(uri, true) === 'pending') notify(pendingNotice(true));
    } catch (error) {
      showSaved(button, false);
      log(`like en échec : ${statusOf(error)}`);
      host.toast(explain(error, {}, LIKED_ERROR));
    } finally {
      delete button.dataset.busy;
    }
  }

  // Titre glissé par l'aléatoire avec recommandations : comme chez Spotify, « + » l'ajoute à la playlist en lecture,
  // pas aux titres likés, puis ouvre le panneau pour le mettre ailleurs. Hors d'une playlist modifiable, c'est un like.
  async function saveRecommended(button, track, uri) {
    const playlistId = PLAYLIST_CONTEXT.exec(player.getState().context?.uri ?? '')?.[1];
    let playlist = null;
    try {
      playlist = playlistId ? (await loadEditablePlaylists()).find((entry) => entry.id === playlistId) : null;
    } catch (error) {
      log(`playlists modifiables indisponibles : ${statusOf(error)}`);
    }
    if (!playlist) {
      await like(button, uri);
      return;
    }
    await actions.addToPlaylist(playlist, uri);
    toggleSavePanel(button, track, { liked: false });
  }

  // Bouton « + » d'un titre. Premier clic : like. Une fois le titre liké, le bouton ouvre le panneau des playlists.
  // « source » est un titre, ou une fonction qui renvoie le titre du moment (barre de lecture).
  function saveButton(source, { className, size }) {
    const button = el('button', { class: `${className} save-button`, attrs: { type: 'button', 'data-size': size } });
    paintSave(button, false);
    saveStates.set(button, { source, liked: false });
    saveButtonRefs.add(new WeakRef(button));
    showSaved(button, false);
    startPlacementIndex();
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const track = typeof source === 'function' ? source() : source;
      const { uri } = describeTrack(track);
      if (!uri || button.dataset.busy) return;
      if (button.classList.contains('is-on')) toggleSavePanel(button, track, { liked: saveStates.get(button).liked });
      else if (isRecommended(uri)) saveRecommended(button, track, uri);
      else like(button, uri);
    });
    return button;
  }

  // Coche « dans la bibliothèque » de l'en-tête d'une playlist ou d'un album.
  function libraryButton(kind, entity, className) {
    const id = entityId(entity);
    const uri = `spotify:${kind}:${id}`;
    const button = el('button', { class: `${className} library-button`, attrs: { type: 'button' } });
    let saved = null;

    function show(value) {
      if (value === saved) return;
      saved = value;
      const label = value ? LIBRARY_LABELS[kind]?.remove ?? LIBRARY_REMOVE_LABEL : LIBRARY_LABELS[kind]?.add ?? LIBRARY_ADD_LABEL;
      button.classList.toggle('is-on', value);
      button.replaceChildren(icon(value ? 'checkCircle' : 'plusCircle', 24));
      button.title = label;
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-pressed', String(value));
    }

    show(false);
    button.disabled = true;
    const known = kind === 'playlist' ? loadPlaylists().then(() => isLibraryPlaylist(id)) : isLiked(uri);
    known.then(show, (error) => log(`état de la bibliothèque indisponible : ${statusOf(error)}`)).finally(() => {
      button.disabled = !id;
    });
    button.addEventListener('click', async () => {
      button.disabled = true;
      await actions.changeSaved(kind, entity, !saved);
      button.disabled = false;
    });
    const stop = savedChanges.subscribe((change) => {
      if (!button.isConnected) stop();
      else if (change.uri === uri) show(change.saved);
    });
    return button;
  }

  return {
    track: (node, source, context = null) => attach(node, MENU_LABELS.track, () => {
      const track = typeof source === 'function' ? source() : source;
      return track ? trackItems(track, actions, context) : null;
    }),
    playlist: (node, playlist) => attach(node, MENU_LABELS.playlist, () => itemsFor.playlist(playlist)),
    album: (node, album) => attach(node, MENU_LABELS.album, () => itemsFor.album(album)),
    artist: (node, artist) => attach(node, MENU_LABELS.artist, () => itemsFor.artist(artist)),
    liked: (node) => attach(node, MENU_LABELS.playlist, () => likedListItems(actions)),
    episodes: (node) => attach(node, MENU_LABELS.playlist, () => [
      { label: 'Ouvrir', icon: 'podcast', onSelect: () => actions.navigate({ name: EPISODES_ID }) },
      pinItem(EPISODES_ID, actions),
    ]),
    rewind: (node) => attach(node, MENU_LABELS.playlist, () => [
      { label: 'Ouvrir', icon: 'clock', onSelect: () => actions.navigate({ name: 'rewind' }) },
      pinItem(REWIND_ID, actions),
    ]),
    pinned: (node, pin) => attach(node, MENU_LABELS.playlist, () => pinnedItems(pin, actions)),
    folder: (node, folder) => attach(node, MENU_LABELS.folder, () => folderItems(folder, actions)),
    // Menus ouverts par un bouton (« … » d'un en-tête, « + » de la barre latérale) plutôt qu'au clic droit.
    openFor: (anchor, kind, entity) => toggleAnchored(anchor, MENU_LABELS[kind], itemsFor[kind](entity)),
    openCreate: (anchor) => toggleAnchored(anchor, MENU_LABELS.create, createItems(actions)),
    toggleLiked: actions.toggleLiked,
    addToPlaylist: actions.addToPlaylist,
    editPlaylist: actions.editPlaylist,
    createPlaylist: () => actions.createPlaylist(),
    createSmart: (forgotten) => actions.createSmart(forgotten),
    buildMix: (kind) => actions.buildMix(kind),
    saveButton,
    libraryButton,
    toggleSavePanel,
    closeSavePanel(anchor) {
      if (isMenuAnchoredTo(anchor)) closeMenus({ refocus: false });
    },
  };
}
