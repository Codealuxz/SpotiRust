import { get, post } from './api.js';
import { log } from './bridge.js';
import * as player from './player.js';
import { recommend } from './recommend.js';
import { likedLibrary } from './liked-library.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import { reshuffleAround, unshuffleAround } from './actions.js';

// Aléatoire avec recommandations : après quelques titres de la liste, un titre proche des deux qui l'entourent
// (celui qui se termine et celui qui suit) est glissé dans la file. Spotify n'ouvre pas son propre mode à l'API.
const STORAGE_KEY = 'spotirust-smart-shuffle';
const EVERY = 2;
const PAGE = 50;
// Assez pour cerner l'univers d'une grande playlist sans la lire en entier.
const PLAYLIST_SAMPLE = 400;
const PLAYLIST_FIELDS = 'total,items(item(uri,id,name,artists(id,name)),track(uri,id,name,artists(id,name)))';
const PLAYLIST_URI = /^spotify:playlist:([0-9A-Za-z]{22})$/;
// Poids des deux titres autour de l'emplacement dans le tirage des artistes de la playlist.
const NEIGHBOUR_WEIGHT = 3;
const HISTORY_MAX = 20;
// Étincelles de fond d'un titre recommandé : [gauche %, haut %, taille px].
const GLINTS = [[3, 10, 7], [19, 58, 5], [37, 6, 6], [55, 62, 7], [72, 12, 5], [90, 54, 6]];
const GLINT_STAGGER_MS = 380;
const RECO_LABEL = 'Recommandé par l’aléatoire';
const ID_FROM_URI = /^spotify:(?:track|artist):([0-9A-Za-z]{22})$/;

let smart = localStorage.getItem(STORAGE_KEY) === '1';
const listeners = new Set();
const inserted = new Set();
let lastUri = null;
let sinceInsert = 0;
let busy = false;
const history = [];
const contextTracks = new Map();

const idOf = (uri) => ID_FROM_URI.exec(uri ?? '')?.[1] ?? null;

// Les titres du lecteur ne portent que des URI : la recherche de recommandations attend des identifiants.
const asSeed = (track) => ({
  id: idOf(track.uri),
  uri: track.uri,
  name: track.name,
  artists: (track.artists ?? []).map((artist) => ({ id: idOf(artist.uri), name: artist.name })),
});

export const isSmartShuffle = () => smart && player.getState().shuffle;
export const isRecommended = (uri) => inserted.has(uri);

function glints() {
  return el('span', { class: 'reco-glints', attrs: { 'aria-hidden': 'true' } }, GLINTS.map(([x, y, size], index) => {
    const glint = el('span', { class: 'reco-glint' }, [icon('sparkle', size)]);
    glint.style.cssText = `left:${x}%;top:${y}%;animation-delay:${index * GLINT_STAGGER_MS}ms`;
    return glint;
  }));
}

// Titre d'un morceau glissé par l'aléatoire : grande étincelle devant, petites étincelles en fond.
export function paintRecoTitle(node, text, recommended, sparkSize = 0) {
  const label = el('span', { class: 'reco-text', text });
  const decor = recommended
    ? [glints(), el('span', { class: 'reco-spark', attrs: { title: RECO_LABEL, 'aria-label': RECO_LABEL } }, [icon('sparkle', sparkSize)])]
    : [];
  node.replaceChildren(...decor, label);
  node.classList.toggle('is-reco', recommended);
}

export function onSmartShuffle(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const isSmartEnabled = () => smart;

export function setSmart(enabled) {
  if (smart === enabled) return;
  smart = enabled;
  localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  sinceInsert = 0;
  log(`aléatoire avec recommandations : ${enabled ? 'activé' : 'coupé'}`);
  for (const listener of listeners) listener(enabled);
}

// Trois états, comme chez Spotify : coupé, aléatoire, aléatoire avec recommandations.
export async function cycleShuffle() {
  const { shuffle } = player.getState();
  if (!shuffle) {
    setSmart(false);
    await player.setShuffle(true);
    reshuffleAround().catch((error) => log(`aléatoire : mélange refusé (${error.status ?? error.name})`));
  } else if (!smart) {
    setSmart(true);
  } else {
    setSmart(false);
    await player.setShuffle(false);
    unshuffleAround().catch((error) => log(`aléatoire : remise dans l’ordre refusée (${error.status ?? error.name})`));
  }
}

export const shuffleLabel = () => (isSmartShuffle() ? 'Aléatoire avec recommandations' : player.getState().shuffle ? 'Lecture aléatoire' : 'Lecture aléatoire coupée');

async function loadPlaylist(id) {
  const path = `/v1/playlists/${id}/items`;
  const first = await get(path, { limit: PAGE, fields: PLAYLIST_FIELDS });
  const total = Math.min(first?.total ?? 0, PLAYLIST_SAMPLE);
  const offsets = [];
  for (let offset = PAGE; offset < total; offset += PAGE) offsets.push(offset);
  const rest = await Promise.all(offsets.map((offset) => get(path, { limit: PAGE, offset, fields: PLAYLIST_FIELDS })));
  return [first, ...rest].flatMap((page) => (page?.items ?? []).map((entry) => entry?.item ?? entry?.track)).filter((track) => idOf(track?.uri));
}

// Titres du contexte en lecture : c'est eux qui donnent l'univers des recommandations.
function tracksOf(contextUri) {
  // La bibliothèque des likes a son propre cache, qui se libère seul : la garder ici l'empêcherait.
  if (contextUri.endsWith(':collection')) return likedLibrary().then((tracks) => tracks ?? [], () => []);
  if (!contextTracks.has(contextUri)) {
    // Seul le contexte en cours sert : les autres ne s'accumulent pas au fil des écoutes.
    contextTracks.clear();
    const playlistId = PLAYLIST_URI.exec(contextUri)?.[1];
    const loading = playlistId ? loadPlaylist(playlistId) : contextUri.endsWith(':collection') ? likedLibrary() : Promise.resolve([]);
    contextTracks.set(contextUri, loading.then((tracks) => tracks ?? [], (error) => {
      contextTracks.delete(contextUri);
      log(`aléatoire avec recommandations : playlist illisible (${error.status ?? error.name})`);
      return [];
    }));
  }
  return contextTracks.get(contextUri);
}

async function insertBetween(current, next, state) {
  busy = true;
  try {
    const [liked, playlist] = await Promise.all([likedLibrary().then((tracks) => tracks ?? []), tracksOf(state.context.uri)]);
    const neighbours = [current, next].filter(Boolean).map(asSeed);
    // Les artistes sont tirés parmi ceux de la playlist ; les deux titres voisins font juste pencher le tirage.
    const seeds = playlist.length ? [...playlist, ...Array.from({ length: NEIGHBOUR_WEIGHT }, () => neighbours).flat()] : neighbours;
    const exclude = [...liked, ...[...inserted].map((uri) => ({ uri }))];
    const [picked] = await recommend(`smart ${state.context.uri}`, seeds, 1, { exclude });
    if (!picked || !isSmartShuffle()) return;
    await post('/v1/me/player/queue', { query: { uri: picked.uri, device_id: state.deviceId } });
    inserted.add(picked.uri);
    log('aléatoire avec recommandations : un titre glissé dans la file');
  } catch (error) {
    log(`aléatoire avec recommandations : ajout refusé (${error.status ?? error.name})`);
  } finally {
    busy = false;
  }
}

// Spotify oublie un titre de la file une fois passé : revenir en arrière sauterait la reco.
// Elle est donc remise en tête de file, suivie du titre en cours, puis on avance jusqu'à elle.
async function replayRecommended() {
  const { track, deviceId } = player.getState();
  const before = history.at(-2);
  if (!track || !deviceId || history.at(-1) !== track.uri || !inserted.has(before) || inserted.has(track.uri)) return false;
  await post('/v1/me/player/queue', { query: { uri: before, device_id: deviceId } });
  await post('/v1/me/player/queue', { query: { uri: track.uri, device_id: deviceId } });
  await player.next();
  log('aléatoire avec recommandations : retour sur le titre glissé');
  return true;
}

function onPlayer(state) {
  const uri = state.track?.uri ?? null;
  if (!uri || uri === lastUri) return;
  lastUri = uri;
  history.push(uri);
  if (history.length > HISTORY_MAX) history.shift();
  if (!isSmartShuffle() || !state.context || !state.deviceId || inserted.has(uri)) return;
  sinceInsert += 1;
  const next = state.nextTrack;
  if (sinceInsert < EVERY || busy || (next && inserted.has(next.uri))) return;
  sinceInsert = 0;
  insertBetween(state.track, next, state);
}

export function initSmartShuffle() {
  player.subscribe(onPlayer);
  player.interceptPrevious(replayRecommended);
}
