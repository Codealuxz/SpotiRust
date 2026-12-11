import { log } from './bridge.js';

// Compteur d'écoutes tenu par l'app, et agrégats de l'export Spotify importé. Rien ne quitte ce Mac.
const LOCAL_KEY = 'spotirust.history';
const IMPORT_KEY = 'spotirust.wrapped';
const PLAY_MIN_MS = 30000;
// Écoute qui compte pour les recommandations : en dessous, le titre a été passé.
const HEARD_MIN_MS = 45000;
const SAVE_INTERVAL_MS = 60000;
const MAX_TRACKS = 1500;
const MAX_DAYS = 400;
const MAX_TEXT = 160;
const MAX_STEP_MS = 2000;
const TOP_KEPT = 50;
const MONTHS = 12;
const SCROBBLE_MIN_MS = 30000;
const SCROBBLE_AFTER_MS = 240000;
// ListenBrainz ne donne pas la durée écoutée : une écoute vaut une durée moyenne de titre.
const AVERAGE_PLAY_MS = 210000;
const TRACK_URI_PATTERN = /^spotify:track:[0-9A-Za-z]{22}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const YEAR_PATTERN = /^\d{4}$/;
const IMAGE_URL_PATTERN = /^https:\/\/[a-z0-9.-]+\.(?:scdn\.co|spotifycdn\.com)\//;

const text = (value) => (typeof value === 'string' ? value.slice(0, MAX_TEXT) : '');
const amount = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);
const dayOf = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

function readLocal() {
  const empty = { since: Date.now(), tracks: {}, days: {} };
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? 'null');
  } catch {
    log('rétrospective : compteur illisible, remis à zéro');
    return empty;
  }
  if (!stored || typeof stored !== 'object') return empty;
  const tracks = {};
  for (const [uri, entry] of Object.entries(stored.tracks ?? {})) {
    if (!TRACK_URI_PATTERN.test(uri) || !entry) continue;
    // Les compteurs d'avant ce seuil n'ont que les écoutes de 30 s : elles en tiennent lieu.
    tracks[uri] = { n: amount(entry.n), heard: amount(entry.heard ?? entry.n), heardAt: amount(entry.heardAt ?? entry.last), ms: amount(entry.ms), last: amount(entry.last), name: text(entry.name), artist: text(entry.artist), image: IMAGE_URL_PATTERN.test(entry.image ?? '') ? entry.image : null };
  }
  const days = {};
  for (const [day, ms] of Object.entries(stored.days ?? {})) if (DAY_PATTERN.test(day)) days[day] = amount(ms);
  return { since: amount(stored.since) || Date.now(), tracks, days };
}

const local = readLocal();
let playing = { uri: null, ms: 0, counted: false, heard: false, scrobbled: false };
const scrobbleListeners = new Set();

export function onScrobble(listener) {
  scrobbleListeners.add(listener);
  return () => scrobbleListeners.delete(listener);
}
let dirty = false;
let lastSave = 0;

function saveLocal() {
  if (!dirty) return;
  const uris = Object.keys(local.tracks);
  if (uris.length > MAX_TRACKS) {
    for (const uri of uris.sort((first, second) => local.tracks[first].ms - local.tracks[second].ms).slice(0, uris.length - MAX_TRACKS)) delete local.tracks[uri];
  }
  const days = Object.keys(local.days).sort();
  for (const day of days.slice(0, Math.max(0, days.length - MAX_DAYS))) delete local.days[day];
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(local));
    dirty = false;
    lastSave = performance.now();
  } catch (error) {
    log(`rétrospective : compteur non enregistré (${error.name})`);
  }
}
window.addEventListener('pagehide', saveLocal);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) saveLocal();
});

// Appelé par le lecteur pendant la lecture : « elapsed » est le temps réel écoulé depuis l'appel précédent.
export function recordListening(track, elapsed) {
  if (!TRACK_URI_PATTERN.test(track?.uri ?? '')) return;
  const step = Math.min(amount(elapsed), MAX_STEP_MS);
  if (playing.uri !== track.uri) playing = { uri: track.uri, ms: 0, counted: false, heard: false, scrobbled: false };
  const entry = local.tracks[track.uri] ??= { n: 0, heard: 0, heardAt: 0, ms: 0, last: 0, name: '', artist: '', image: null };
  entry.last = Date.now();
  entry.name = text(track.name);
  entry.artist = text((track.artists ?? []).map((artist) => artist?.name).filter(Boolean).join(', '));
  const image = track.album?.images?.at(-1)?.url;
  entry.image = IMAGE_URL_PATTERN.test(image ?? '') ? image : entry.image;
  entry.ms += step;
  playing.ms += step;
  if (!playing.counted && playing.ms >= PLAY_MIN_MS) {
    playing.counted = true;
    entry.n += 1;
  }
  // Un titre plus court que le seuil compte s'il est écouté presque en entier.
  const duration = amount(track.duration_ms);
  const heardAfter = duration > 0 ? Math.min(HEARD_MIN_MS, duration * 0.9) : HEARD_MIN_MS;
  if (!playing.heard && playing.ms >= heardAfter) {
    playing.heard = true;
    entry.heard += 1;
  }
  if (playing.heard) entry.heardAt = Date.now();
  // Règle commune aux services d'écoute (Last.fm, ListenBrainz) : un titre de plus de 30 s compte après la moitié de sa durée, ou 4 minutes.
  if (!playing.scrobbled && duration > SCROBBLE_MIN_MS && playing.ms >= Math.min(duration / 2, SCROBBLE_AFTER_MS)) {
    playing.scrobbled = true;
    for (const listener of scrobbleListeners) listener(track, Math.round((Date.now() - playing.ms) / 1000));
  }
  const day = dayOf(new Date());
  local.days[day] = (local.days[day] ?? 0) + step;
  dirty = true;
  if (performance.now() - lastSave > SAVE_INTERVAL_MS) saveLocal();
}

const keyOf = (artist, name) => `${artist.split(', ')[0].toLowerCase()}\u0001${name.toLowerCase()}`;
let external = { tracks: {}, days: {}, first: 0 };

// Historique ListenBrainz agrégé (voir listenbrainz.js) : fusionné avec le compteur local sans compter deux fois une même écoute.
export function setExternalHistory(history) {
  external = history ?? { tracks: {}, days: {}, first: 0 };
}

// Faux pour un titre que l'app n'a jamais vu écouté 45 s d'affilée. Un titre joué ailleurs (téléphone) reste admis : sa durée d'écoute est inconnue.
export function wasHeard(track) {
  const entry = TRACK_URI_PATTERN.test(track?.uri ?? '') ? local.tracks[track.uri] : null;
  return !entry || entry.heard > 0;
}

// Dernière vraie écoute connue d'un titre (45 s au moins), par l'app ou par ListenBrainz (téléphone, autres appareils).
export function lastPlayed(track) {
  const mine = (TRACK_URI_PATTERN.test(track?.uri ?? '') && local.tracks[track.uri]?.heardAt) || 0;
  const name = text(track?.name);
  const artist = text((track?.artists ?? []).map((credit) => credit?.name).filter(Boolean).join(', '));
  return Math.max(mine, (external.tracks[keyOf(artist, name)]?.last ?? 0) * 1000);
}

function mergedTracks() {
  const merged = new Map();
  for (const [uri, entry] of Object.entries(local.tracks)) merged.set(keyOf(entry.artist, entry.name), { uri, ...entry });
  for (const [key, entry] of Object.entries(external.tracks)) {
    const known = merged.get(key);
    if (!known) {
      merged.set(key, { uri: null, n: entry.n, ms: entry.n * AVERAGE_PLAY_MS, name: entry.name, artist: entry.artist, image: null });
    } else if (entry.n > known.n) {
      const perPlay = known.n > 0 ? known.ms / known.n : AVERAGE_PLAY_MS;
      merged.set(key, { ...known, n: entry.n, ms: Math.round(entry.n * perPlay) });
    }
  }
  return [...merged.values()];
}

const dayMs = (day) => Math.max(local.days[day] ?? 0, (external.days[day] ?? 0) * AVERAGE_PLAY_MS);

export { dayOf };

export function localStats(dayCount) {
  const tracks = mergedTracks().sort((first, second) => second.ms - first.ms);
  const today = new Date();
  const days = Array.from({ length: dayCount }, (unused, index) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (dayCount - 1 - index));
    return { date, ms: dayMs(dayOf(date)) };
  });
  const artists = new Map();
  for (const track of tracks) {
    // Seul le premier artiste est crédité : un titre à plusieurs ne doit pas compter deux fois.
    const name = track.artist.split(', ')[0];
    if (!name) continue;
    const entry = artists.get(name) ?? { name, ms: 0, n: 0, image: null };
    entry.ms += track.ms;
    entry.n += track.n;
    entry.image ??= track.image;
    artists.set(name, entry);
  }
  let streak = 0;
  for (let back = 0; back < MAX_DAYS; back += 1) {
    const heard = dayMs(dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - back))) > 0;
    // Aujourd'hui peut encore être vide sans casser la série en cours.
    if (!heard && back > 0) break;
    if (heard) streak += 1;
  }
  return {
    since: new Date(external.first > 0 ? Math.min(local.since, external.first * 1000) : local.since),
    ms: tracks.reduce((sum, track) => sum + track.ms, 0),
    plays: tracks.reduce((sum, track) => sum + track.n, 0),
    distinct: tracks.length,
    tracks: tracks.slice(0, TOP_KEPT),
    artists: [...artists.values()].sort((first, second) => second.ms - first.ms).slice(0, TOP_KEPT),
    days,
    streak,
  };
}

// Une ligne de l'export Spotify, dans l'un de ses deux formats (historique étendu ou historique d'un an).
function readEntry(entry) {
  const ms = amount(entry?.ms_played ?? entry?.msPlayed);
  const name = text(entry?.master_metadata_track_name ?? entry?.trackName);
  const artist = text(entry?.master_metadata_album_artist_name ?? entry?.artistName);
  const stamp = typeof (entry?.ts ?? entry?.endTime) === 'string' ? new Date(String(entry.ts ?? entry.endTime).replace(' ', 'T')) : null;
  if (!name || !artist || !stamp || Number.isNaN(stamp.getTime()) || ms === 0) return null;
  const uri = TRACK_URI_PATTERN.test(entry.spotify_track_uri ?? '') ? entry.spotify_track_uri : null;
  return { ms, name, artist, uri, year: String(stamp.getFullYear()), month: stamp.getMonth() };
}

const rank = (map) => [...map.values()].sort((first, second) => second.ms - first.ms).slice(0, TOP_KEPT);

function bump(map, key, base, ms) {
  const entry = map.get(key) ?? { ...base, ms: 0, n: 0 };
  entry.ms += ms;
  if (ms >= PLAY_MIN_MS) entry.n += 1;
  map.set(key, entry);
}

// Agrège les fichiers de l'export par année ; seuls les classements et les totaux sont gardés.
export async function importExport(files) {
  const years = new Map();
  let read = 0;
  for (const file of files) {
    let entries;
    try {
      entries = JSON.parse(await file.text());
    } catch {
      continue;
    }
    if (!Array.isArray(entries)) continue;
    for (const raw of entries) {
      const entry = readEntry(raw);
      if (!entry) continue;
      read += 1;
      const year = years.get(entry.year) ?? { ms: 0, plays: 0, months: Array(MONTHS).fill(0), tracks: new Map(), artists: new Map() };
      year.ms += entry.ms;
      if (entry.ms >= PLAY_MIN_MS) year.plays += 1;
      year.months[entry.month] += entry.ms;
      bump(year.tracks, `${entry.name}\n${entry.artist}`, { name: entry.name, artist: entry.artist, uri: entry.uri }, entry.ms);
      bump(year.artists, entry.artist, { name: entry.artist }, entry.ms);
      years.set(entry.year, year);
    }
  }
  if (read === 0) return null;
  const result = {};
  for (const [name, year] of years) result[name] = { ms: year.ms, plays: year.plays, months: year.months, artistCount: year.artists.size, trackCount: year.tracks.size, tracks: rank(year.tracks), artists: rank(year.artists) };
  localStorage.setItem(IMPORT_KEY, JSON.stringify(result));
  log(`rétrospective : export importé, ${read} écoutes sur ${years.size} années`);
  return readImport();
}

export function readImport() {
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(IMPORT_KEY) ?? 'null');
  } catch {
    return null;
  }
  if (!stored || typeof stored !== 'object') return null;
  const years = {};
  for (const [name, year] of Object.entries(stored)) {
    if (!YEAR_PATTERN.test(name) || !year) continue;
    const list = (items, withArtist) => (Array.isArray(items) ? items : []).slice(0, TOP_KEPT).map((item) => ({
      name: text(item?.name),
      artist: withArtist ? text(item?.artist) : '',
      uri: TRACK_URI_PATTERN.test(item?.uri ?? '') ? item.uri : null,
      ms: amount(item?.ms),
      n: amount(item?.n),
    })).filter((item) => item.name);
    years[name] = {
      ms: amount(year.ms),
      plays: amount(year.plays),
      months: Array.from({ length: MONTHS }, (unused, index) => amount(year.months?.[index])),
      artistCount: amount(year.artistCount),
      trackCount: amount(year.trackCount),
      tracks: list(year.tracks, true),
      artists: list(year.artists, false),
    };
  }
  return Object.keys(years).length ? years : null;
}

export function forgetImport() {
  localStorage.removeItem(IMPORT_KEY);
}
