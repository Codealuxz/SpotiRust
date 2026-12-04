import { log } from './bridge.js';

// Compteur d'écoutes tenu par l'app, et agrégats de l'export Spotify importé. Rien ne quitte ce Mac.
const LOCAL_KEY = 'spotirust.history';
const IMPORT_KEY = 'spotirust.wrapped';
const PLAY_MIN_MS = 30000;
const SAVE_INTERVAL_MS = 15000;
const MAX_TRACKS = 1500;
const MAX_DAYS = 400;
const MAX_TEXT = 160;
const MAX_STEP_MS = 2000;
const TOP_KEPT = 50;
const MONTHS = 12;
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
    tracks[uri] = { n: amount(entry.n), ms: amount(entry.ms), name: text(entry.name), artist: text(entry.artist), image: IMAGE_URL_PATTERN.test(entry.image ?? '') ? entry.image : null };
  }
  const days = {};
  for (const [day, ms] of Object.entries(stored.days ?? {})) if (DAY_PATTERN.test(day)) days[day] = amount(ms);
  return { since: amount(stored.since) || Date.now(), tracks, days };
}

const local = readLocal();
let playing = { uri: null, ms: 0, counted: false };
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

// Appelé par le lecteur pendant la lecture : « elapsed » est le temps réel écoulé depuis l'appel précédent.
export function recordListening(track, elapsed) {
  if (!TRACK_URI_PATTERN.test(track?.uri ?? '')) return;
  const step = Math.min(amount(elapsed), MAX_STEP_MS);
  if (playing.uri !== track.uri) playing = { uri: track.uri, ms: 0, counted: false };
  const entry = local.tracks[track.uri] ??= { n: 0, ms: 0, name: '', artist: '', image: null };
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
  const day = dayOf(new Date());
  local.days[day] = (local.days[day] ?? 0) + step;
  dirty = true;
  if (performance.now() - lastSave > SAVE_INTERVAL_MS) saveLocal();
}

export function localStats(dayCount) {
  const tracks = Object.entries(local.tracks).map(([uri, entry]) => ({ uri, ...entry })).sort((first, second) => second.ms - first.ms);
  const today = new Date();
  const days = Array.from({ length: dayCount }, (unused, index) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (dayCount - 1 - index));
    return { date, ms: local.days[dayOf(date)] ?? 0 };
  });
  return {
    since: new Date(local.since),
    ms: tracks.reduce((sum, track) => sum + track.ms, 0),
    plays: tracks.reduce((sum, track) => sum + track.n, 0),
    tracks: tracks.slice(0, TOP_KEPT),
    days,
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
