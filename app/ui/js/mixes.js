// Playlists maison de SpotiRust, de vraies playlists Spotify refaites chaque semaine :
// « Nouveautés du … » (sorties récentes des artistes écoutés) et « Découvertes du <jour> » (artistes proches, encore jamais écoutés).
// Deezer trouve les titres (gratuit, sans compte) ; Spotify n'est appelé que pour les retrouver, une requête par titre, espacées.
import { get, put, post } from './api.js';
import { likedLibrary } from './liked-library.js';
import { wasHeard } from './history.js';
import { request, send, log } from './bridge.js';
import { loadTopArtists, loadFollowedArtists, rememberPlaylist, patchPlaylist } from './library.js';
import { startBuild } from './building.js';
import { iconPaths } from './icons.js';
import { excludedArtists, excludedUris } from './excluded.js';

const STORE_KEY = 'spotirust-mixes';
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const START_DELAY_MS = 60000;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const RELEASE_DAYS = 14;
const RELEASES_MAX = 30;
const TRACKS_PER_RELEASE = 3;
const DISCOVER_MAX = 40;
const SEARCH_GAP_MS = 300;
const LIKED_ARTISTS = 40;
const RECENT_TRACKS = 50;
const RECENT_LIKES = 50;
const WRITE_BATCH = 100;
const DATE_FORMAT = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long' });
const WEEKDAY_FORMAT = new Intl.DateTimeFormat('fr-FR', { weekday: 'long' });
const COVER_SIZE = 640;
const COVER_QUALITY = 0.9;
// À augmenter quand le dessin change : les pochettes déjà envoyées sont alors refaites.
const COVER_VERSION = 1;
const COVER_COLORS = { background: '#111315', accent: '#b8f36b', text: '#f2f3f5' };

export const MIXES = {
  releases: {
    name: () => `Nouveautés du ${DATE_FORMAT.format(new Date())}`,
    description: `Playlist SpotiRust : les sorties des ${RELEASE_DAYS} derniers jours de tes artistes. Refaite chaque semaine.`,
    every: WEEK_MS,
  },
  discover: {
    name: () => `Découvertes du ${WEEKDAY_FORMAT.format(new Date())}`,
    description: 'Playlist SpotiRust : des artistes proches de ceux que tu écoutes, encore jamais écoutés. Refaite chaque jour.',
    every: DAY_MS,
    cover: { icon: 'sparkle', label: 'Découvertes' },
  },
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plain = (text) => String(text ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const quoted = (text) => String(text).replaceAll('"', '');

let saved = null;
let known = {};
async function readMixes() {
  saved ??= request('store_get', { key: STORE_KEY }).then((stored) => {
    known = stored && typeof stored === 'object' ? stored : {};
    return known;
  });
  return saved;
}
// Lecture immédiate, pour les menus : vide tant que le stockage n'a pas été lu.
export const mixKindOf = (id) => Object.keys(MIXES).find((kind) => known[kind]?.id === id) ?? null;
async function writeMix(kind, entry) {
  const mixes = await readMixes();
  mixes[kind] = entry;
  send('store_put', { key: STORE_KEY, value: mixes });
}
export const mixOf = async (kind) => (await readMixes())[kind] ?? null;

// Artistes de l'utilisateur. Les Découvertes partent de ses goûts récents : les 50 derniers titres écoutés
// et les 50 derniers likés, artistes classés par nombre d'apparitions. Suivis, likés et écoutés restent « connus », jamais reproposés.
async function listenedArtists() {
  const [followed, top, recent, liked, banned, bannedUris] = await Promise.all([
    loadFollowedArtists().catch(() => []),
    loadTopArtists().catch(() => []),
    get('/v1/me/player/recently-played', { limit: RECENT_TRACKS }).then((page) => (page?.items ?? []).map((entry) => entry.track).filter(wasHeard), () => []),
    likedLibrary().then((tracks) => tracks ?? []),
    excludedArtists(),
    excludedUris(),
  ]);
  const kept = (track) => track?.uri && !bannedUris.has(track.uri);
  const latestLiked = [...liked].sort((first, second) => String(second.added_at ?? '').localeCompare(String(first.added_at ?? ''))).slice(0, RECENT_LIKES);
  const tally = (tracks) => {
    const counts = new Map();
    for (const track of tracks.filter(kept)) for (const artist of track.artists ?? []) if (artist?.name) counts.set(artist.name, (counts.get(artist.name) ?? 0) + 1);
    return counts;
  };
  const recentCounts = tally([...recent, ...latestLiked]);
  const seeds = [...recentCounts].sort((first, second) => second[1] - first[1]).map(([name]) => name).filter((name) => !banned.has(name));
  const likedCounts = tally(liked);
  const likedTop = [...likedCounts].sort((first, second) => second[1] - first[1]).slice(0, LIKED_ARTISTS).map(([name]) => name);
  log(`découvertes : ${recent.length} écoutes et ${latestLiked.length} likes récents, ${seeds.length} artistes de départ`);
  return {
    seeds,
    all: [...new Set([...followed.map((artist) => artist.name), ...top.map((artist) => artist.name), ...likedTop, ...recentCounts.keys()])],
    known: [...new Set([...followed.map((artist) => artist.name), ...likedCounts.keys(), ...recentCounts.keys()])],
  };
}

async function searchTracks(query, limit) {
  const page = await get('/v1/search', { q: query, type: 'track', limit });
  return (page?.tracks?.items ?? []).filter((track) => track?.uri);
}

async function releaseUris(releases, step) {
  const uris = [];
  for (const [index, release] of releases.entries()) {
    step('Recherche des sorties sur Spotify', index, releases.length);
    try {
      const found = await searchTracks(`album:"${quoted(release.title)}" artist:"${quoted(release.artist)}"`, TRACKS_PER_RELEASE);
      uris.push(...found.filter((track) => plain(track.album?.name).startsWith(plain(release.title).slice(0, 12))).map((track) => track.uri));
    } catch (error) {
      log(`nouveautés : recherche refusée (${error.status ?? error.name})`);
      if (error.status === 429) break;
    }
    await wait(SEARCH_GAP_MS);
  }
  return uris;
}

// Mélange les titres sans jamais mettre deux fois de suite le même artiste : un titre de chaque artiste dans un ordre
// tiré au hasard, puis le deuxième de chacun dans un autre ordre, etc.
function spread(tracks) {
  const groups = new Map();
  for (const track of tracks) {
    const key = plain(track.artist);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(track);
  }
  const shuffled = (list) => {
    const copy = [...list];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const other = Math.floor(Math.random() * (index + 1));
      [copy[index], copy[other]] = [copy[other], copy[index]];
    }
    return copy;
  };
  const lists = [...groups.values()];
  const result = [];
  for (let round = 0; lists.some((list) => list.length > round); round += 1) {
    let turn = shuffled(lists.filter((list) => list.length > round));
    // Le dernier artiste d'un tour ne rouvre pas le suivant.
    if (turn.length > 1 && result.length && plain(turn[0][round].artist) === plain(result.at(-1).artist)) turn = [...turn.slice(1), turn[0]];
    result.push(...turn.map((list) => list[round]));
  }
  return result;
}

// Retrouve sur Spotify des titres proposés par Deezer ; un titre dont l'artiste ne correspond pas est écarté.
async function findOnSpotify(tracks, step = () => {}) {
  const found = [];
  for (const [index, track] of tracks.entries()) {
    step('Recherche des titres sur Spotify', index, tracks.length);
    try {
      const [match] = await searchTracks(`track:"${quoted(track.title)}" artist:"${quoted(track.artist)}"`, 1);
      if (match && (match.artists ?? []).some((artist) => plain(artist.name) === plain(track.artist))) found.push(match);
    } catch (error) {
      log(`découvertes : recherche refusée (${error.status ?? error.name})`);
      if (error.status === 429) break;
    }
    await wait(SEARCH_GAP_MS);
  }
  return found;
}

const discoverUris = async (tracks, step) => (await findOnSpotify(tracks, step)).map((track) => track.uri);

// Recommandations de l'accueil : la même source que les Découvertes, cherchées sur Spotify par petits lots, à la demande.
// La réserve est gardée pour la session : revenir sur l'accueil ne refait pas les appels.
let suggestions = null;

async function suggestionPool() {
  suggestions ??= (async () => {
    const artists = await listenedArtists();
    const found = await request('discover', { seeds: artists.seeds, known: artists.known });
    const bannedUris = await excludedUris();
    return { waiting: spread(found?.tracks ?? []), shown: [], banned: bannedUris };
  })().catch((error) => {
    suggestions = null;
    throw error;
  });
  return suggestions;
}

// Renvoie le lot suivant (titres Spotify complets), vide quand la réserve est épuisée.
export async function moreSuggestions(count) {
  const pool = await suggestionPool();
  const batch = pool.waiting.splice(0, count);
  const found = (await findOnSpotify(batch)).filter((track) => !pool.banned.has(track.uri) && !pool.shown.some((known) => known.uri === track.uri));
  pool.shown.push(...found);
  return { tracks: found, done: pool.waiting.length === 0 };
}

export const shownSuggestions = async () => (suggestions ? (await suggestions).shown : []);

async function replaceItems(id, uris) {
  await put(`/v1/playlists/${id}/items`, { body: { uris: uris.slice(0, WRITE_BATCH) } });
  for (let start = WRITE_BATCH; start < uris.length; start += WRITE_BATCH) {
    await post(`/v1/playlists/${id}/items`, { body: { uris: uris.slice(start, start + WRITE_BATCH) } });
  }
}

// La playlist est créée au premier passage, puis renommée et vidée à chaque mise à jour.
async function ensurePlaylist(kind) {
  const known = await mixOf(kind);
  const name = MIXES[kind].name();
  if (known?.id) {
    try {
      await put(`/v1/playlists/${known.id}`, { body: { name, description: MIXES[kind].description } });
      patchPlaylist(known.id, { name });
      return known.id;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  const playlist = await post('/v1/me/playlists', { body: { name, public: false, description: MIXES[kind].description } });
  if (!playlist?.id) throw new Error('Spotify n’a pas créé la playlist.');
  rememberPlaylist(playlist);
  await writeMix(kind, { id: playlist.id, at: 0 });
  return playlist.id;
}

// Pochette maison (icône sur fond sombre), en JPEG base64 comme l'attend Spotify.
function drawCover({ icon, label }) {
  const canvas = document.createElement('canvas');
  canvas.width = COVER_SIZE;
  canvas.height = COVER_SIZE;
  const context = canvas.getContext('2d');
  context.fillStyle = COVER_COLORS.background;
  context.fillRect(0, 0, COVER_SIZE, COVER_SIZE);
  context.save();
  context.translate(170, 120);
  context.scale(13, 13);
  context.fillStyle = COVER_COLORS.accent;
  for (const path of iconPaths(icon)) context.fill(new Path2D(path));
  context.restore();
  context.fillStyle = COVER_COLORS.text;
  context.font = '700 58px -apple-system, "Segoe UI", system-ui, sans-serif';
  context.textAlign = 'center';
  context.fillText(label, COVER_SIZE / 2, 548);
  return canvas.toDataURL('image/jpeg', COVER_QUALITY).split(',')[1];
}

// Renvoie la version de pochette envoyée, ou celle d'avant si Spotify refuse (session sans l'autorisation des images).
async function sendCover(kind, id, previous) {
  const cover = MIXES[kind].cover;
  if (!cover) return previous;
  const image = drawCover(cover);
  try {
    await put(`/v1/playlists/${id}/images`, { body: image });
    log(`playlist ${kind} : pochette envoyée`);
    patchPlaylist(id, { images: [{ url: `data:image/jpeg;base64,${image}`, width: COVER_SIZE, height: COVER_SIZE }] });
    return COVER_VERSION;
  } catch (error) {
    log(`playlist ${kind} : pochette refusée (${error.status ?? error.name})`);
    return previous;
  }
}

// Playlist déjà créée avec un ancien nom ou sans pochette : remise au goût du jour sans la refaire.
async function refreshLook(kind, entry) {
  const name = MIXES[kind].name();
  log(`playlist ${kind} : nom et pochette mis à jour`);
  try {
    await put(`/v1/playlists/${entry.id}`, { body: { name } });
    patchPlaylist(entry.id, { name });
  } catch (error) {
    log(`playlist ${kind} : renommage refusé (${error.status ?? error.name})`);
    return;
  }
  await writeMix(kind, { ...entry, cover: await sendCover(kind, entry.id, entry.cover) });
}

const running = new Map();

// `onStart(id)` reçoit la playlist dès qu'elle existe, pour l'ouvrir pendant le remplissage.
export function buildMix(kind, onStart = () => {}) {
  if (running.has(kind)) return running.get(kind);
  const job = (async () => {
    const id = await ensurePlaylist(kind);
    onStart(id);
    const started = startBuild(id);
    const build = {
      ...started,
      step(text, done = 0, total = 0) {
        if (!done) log(`playlist ${kind} : ${text}`);
        started.step(text, done, total);
      },
    };
    try {
      build.step('Lecture de tes artistes');
      const artists = await listenedArtists();
      let uris;
      if (kind === 'releases') {
        build.step('Recherche des sorties récentes sur Deezer');
        const found = await request('releases', { artists: artists.all, days: RELEASE_DAYS });
        uris = await releaseUris((found?.releases ?? []).slice(0, RELEASES_MAX), build.step);
      } else {
        build.step('Recherche d’artistes proches sur Deezer');
        const found = await request('discover', { seeds: artists.seeds, known: artists.known });
        uris = await discoverUris(spread((found?.tracks ?? []).slice(0, DISCOVER_MAX)), build.step);
      }
      const bannedUris = await excludedUris();
      uris = [...new Set(uris)].filter((uri) => !bannedUris.has(uri));
      build.step('Remplissage de la playlist', uris.length, uris.length);
      await replaceItems(id, uris);
      const cover = await sendCover(kind, id, (await mixOf(kind))?.cover);
      await writeMix(kind, { id, at: Date.now(), cover });
      log(`playlist ${kind} : ${uris.length} titres`);
      return { id, count: uris.length };
    } finally {
      build.finish();
    }
  })().finally(() => running.delete(kind));
  running.set(kind, job);
  return job;
}

// Au démarrage puis toutes les heures : une playlist déjà créée est refaite quand son délai est passé (un jour pour les découvertes, une semaine pour les nouveautés).
let scheduled = false;

export function scheduleMixes() {
  if (scheduled) return;
  scheduled = true;
  readMixes().catch((error) => log(`playlists SpotiRust illisibles : ${error.message}`));
  const due = async () => {
    for (const kind of Object.keys(MIXES)) {
      const entry = await mixOf(kind);
      if (!entry?.id) continue;
      if (Date.now() - (entry.at ?? 0) < MIXES[kind].every) {
        if (MIXES[kind].cover && entry.cover !== COVER_VERSION) await refreshLook(kind, entry);
        continue;
      }
      await buildMix(kind).catch((error) => log(`playlist ${kind} non refaite : ${error.status ?? error.message}`));
    }
  };
  const check = () => due().catch((error) => log(`playlists SpotiRust : vérification échouée (${error.message})`));
  setTimeout(() => {
    check();
    setInterval(check, CHECK_EVERY_MS);
  }, START_DELAY_MS);
}
