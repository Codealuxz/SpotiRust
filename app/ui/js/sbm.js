// SB'Music en secours : quand Spotify refuse de lancer un titre, le même titre est cherché et lu sur SB'Music.
import { request, log } from './bridge.js';
import { notify } from './menu.js';

const MATCH_PREFIX = 'spotirust.sbm.match.';
// Un titre introuvable est recherché de nouveau au bout d'une semaine : le catalogue grandit.
const MATCH_RETRY_MS = 7 * 24 * 3600 * 1000;
const DURATION_TOLERANCE_S = 3;
const MIN_TITLE_OVERLAP = 0.6;
const SEARCH_LIMIT = 10;
const KNOWN_LIMIT = 5000;
const WALK_DEPTH = 6;
const SKIP_LIMIT = 8;
const TRACK_URI = /^spotify:track:[0-9A-Za-z]{22}$/;

let cachedState = null;

export async function sbmState(fresh = false) {
  if (!cachedState || fresh) cachedState = await request('sbm_state');
  return cachedState;
}

async function change(type, fields = {}) {
  const reply = await request(type, fields);
  if (!reply?.error) cachedState = reply;
  return reply;
}

export const setSbmApp = (clientId, secret) => change('sbm_set_app', { client_id: clientId, secret: secret || null });
export const setSbmBackup = (enabled) => change('sbm_backup', { enabled });
export const logoutSbm = () => change('sbm_logout');
export const loginSbm = () => request('sbm_login');
export const exportSbm = () => request('sbm_export');

// Titres vus passer dans les réponses de Spotify : de quoi les chercher sur SB'Music sans redemander à Spotify.
const known = new Map();

function slim(track) {
  return {
    uri: track.uri,
    name: track.name,
    artists: (track.artists ?? []).map((artist) => ({ name: artist?.name ?? '', uri: artist?.uri ?? null })),
    album: track.album ? { name: track.album.name ?? '', images: Array.isArray(track.album.images) ? track.album.images : [] } : null,
    durationMs: track.duration_ms ?? 0,
  };
}

function walk(value, depth) {
  if (!value || typeof value !== 'object' || depth > WALK_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) walk(item, depth + 1);
    return;
  }
  if (value.type === 'track' && typeof value.uri === 'string' && TRACK_URI.test(value.uri) && typeof value.name === 'string') {
    if (known.size >= KNOWN_LIMIT) known.delete(known.keys().next().value);
    known.set(value.uri, slim(value));
    return;
  }
  for (const child of Object.values(value)) walk(child, depth + 1);
}

export function noteTracks(body) {
  walk(body, 0);
}

export const knownTrack = (uri) => known.get(uri) ?? null;

function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s[-–]\s.*(remaster|version|edit|mix|live|mono|stereo).*$/i, '')
    .replace(/[([].*?(feat|ft\.|with|remaster|version|edit).*?[)\]]/gi, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const tokens = (text) => new Set(normalize(text).split(' ').filter(Boolean));

function overlap(first, second) {
  const a = tokens(first);
  const b = tokens(second);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const token of a) if (b.has(token)) common += 1;
  return common / Math.min(a.size, b.size);
}

// Même règle que l'app iPhone : durée à 3 s près, titre qui se recoupe, artiste en départage.
function pickMatch(track, candidates) {
  const target = track.durationMs / 1000;
  const artists = track.artists.map((artist) => artist.name).join(' ');
  return candidates
    .filter((candidate) => Math.abs(candidate.duration - target) <= DURATION_TOLERANCE_S && overlap(track.name, candidate.title) >= MIN_TITLE_OVERLAP)
    .map((candidate) => ({ candidate, score: overlap(track.name, candidate.title) * 2 + overlap(artists, `${candidate.artist} ${candidate.title}`) - Math.abs(candidate.duration - target) / 10 }))
    .sort((first, second) => second.score - first.score)[0]?.candidate ?? null;
}

async function resolve(track) {
  const key = MATCH_PREFIX + track.uri;
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    if (stored && (stored.id || Date.now() - stored.at < MATCH_RETRY_MS)) return stored.id ?? null;
  } catch {
    localStorage.removeItem(key);
  }
  const query = `${normalize(track.name)} ${track.artists[0]?.name ?? ''}`.trim();
  const reply = await request('sbm_search', { query, limit: SEARCH_LIMIT });
  if (reply?.error) throw new Error(reply.error);
  const match = pickMatch(track, Array.isArray(reply?.tracks) ? reply.tracks : []);
  const id = match?.id != null ? String(match.id) : null;
  localStorage.setItem(key, JSON.stringify({ id, at: Date.now() }));
  return id;
}

export async function backupAvailable() {
  const state = await sbmState().catch(() => null);
  return Boolean(state?.connected && state?.backup);
}

const audio = new Audio();
audio.preload = 'auto';
const backup = { active: false, uris: [], index: 0, turn: 0, track: null, listener: null, warned: false };

export const backupActive = () => backup.active;

function report() {
  backup.listener?.({
    track: backup.track,
    paused: audio.paused,
    position: Math.round((audio.currentTime || 0) * 1000),
    duration: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : backup.track?.durationMs ?? 0,
  });
}

for (const event of ['play', 'pause', 'loadedmetadata', 'seeked']) audio.addEventListener(event, report);
audio.addEventListener('ended', () => {
  if (backup.active) nextBackup().catch((error) => log(`secours : suite impossible (${error.message})`));
});
audio.addEventListener('error', () => {
  if (backup.active) log(`secours : flux illisible (${audio.error?.code ?? '?'})`);
});

export function onBackup(listener) {
  backup.listener = listener;
}

// Lance la liste à partir de `index` ; les titres absents de SB'Music sont sautés. Faux si rien n'a pu être lu.
async function playFrom(index, positionMs = 0, step = 1) {
  const turn = ++backup.turn;
  const state = await sbmState();
  for (let skipped = 0; skipped < SKIP_LIMIT && index >= 0 && index < backup.uris.length; skipped += 1, index += step) {
    const track = knownTrack(backup.uris[index]);
    if (!track) continue;
    let id = null;
    try {
      id = await resolve(track);
    } catch (error) {
      log(`secours : recherche refusée (${error.message})`);
      return false;
    }
    if (turn !== backup.turn) return true;
    if (!id) continue;
    backup.index = index;
    backup.track = track;
    backup.active = true;
    audio.src = `/sbm/stream/${encodeURIComponent(id)}?k=${encodeURIComponent(state.streamKey)}`;
    if (positionMs > 0) audio.addEventListener('loadedmetadata', () => { audio.currentTime = positionMs / 1000; }, { once: true });
    report();
    try {
      await audio.play();
    } catch (error) {
      log(`secours : lecture refusée (${error.name})`);
      return false;
    }
    if (!backup.warned) {
      backup.warned = true;
      notify('Spotify ne répond pas : lecture via SB’Music');
    }
    return true;
  }
  return false;
}

export async function playBackup(uris, index, positionMs = 0) {
  backup.uris = uris.filter((uri) => TRACK_URI.test(uri));
  if (!backup.uris.length) return false;
  log(`secours : WebM Opus ${audio.canPlayType('audio/webm; codecs="opus"') || 'non pris en charge'}`);
  return playFrom(Math.max(0, Math.min(index, backup.uris.length - 1)), positionMs);
}

export function stopBackup() {
  if (!backup.active) return;
  backup.active = false;
  backup.turn += 1;
  backup.warned = false;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
}

export async function toggleBackup() {
  if (audio.paused) await audio.play();
  else audio.pause();
}

export const nextBackup = () => playFrom(backup.index + 1);

export async function previousBackup() {
  if (audio.currentTime > 3 || backup.index === 0) {
    audio.currentTime = 0;
    return true;
  }
  return playFrom(backup.index - 1, 0, -1);
}

export function seekBackup(milliseconds) {
  audio.currentTime = milliseconds / 1000;
}

export function setBackupVolume(gain) {
  audio.volume = Math.min(1, Math.max(0, gain));
}

export const backupPosition = () => Math.round((audio.currentTime || 0) * 1000);
