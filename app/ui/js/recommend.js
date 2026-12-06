import { get } from './api.js';
import { log } from './bridge.js';
import { loadTopArtists } from './library.js';

// Recommandations d'une playlist. La route officielle est dépréciée : elle est essayée une fois par session, puis
// remplacée par un tirage maison parmi les albums des artistes les plus présents de la playlist.
const OFFICIAL_PATH = '/v1/recommendations';
const OFFICIAL_SEEDS = 5;
const OFFICIAL_LIMIT = 30;
const CANDIDATE_ARTISTS = 5;
const DRAWN_ARTISTS = 3;
const ALBUMS_PER_ARTIST = 2;
const ALBUM_PAGE = 10;
const TRACK_PAGE = 50;
// Intros, interludes et versions dépouillées détonnent au milieu d'une playlist : ils ne sont pas proposés.
const FILLER_NAME = /\b(?:intro|outro|interlude|skit|instrumental|a ?cappella|acapella)\b/i;
const MIN_SONG_MS = 90_000;
const TRACK_URI_PATTERN = /^spotify:track:[0-9A-Za-z]{22}$/;
const ID_PATTERN = /^[0-9A-Za-z]{22}$/;
// « Titre - Remastered 2011 » et « Titre (Live) » comptent pour le même morceau que « Titre ».
const VERSION_SUFFIX = /\s+(?:-\s|\(|\[).*$/;

let officialRefused = false;
const pools = new Map();
const shown = new Map();

const statusOf = (error) => error.status ?? error.name;
const keyOf = (track) => `${(track.name ?? '').toLowerCase().replace(VERSION_SUFFIX, '')} ${track.artists?.[0]?.id ?? track.artists?.[0]?.name ?? ''}`;
const isUsable = (track) => TRACK_URI_PATTERN.test(track?.uri ?? '') && track.is_playable !== false;

const isSong = (track) => !FILLER_NAME.test(track.name ?? '') && !(track.duration_ms < MIN_SONG_MS);

function shuffled(items) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const swap = Math.floor(Math.random() * (index + 1));
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

async function official(tracks) {
  const seeds = shuffled(tracks.map((track) => track.id).filter((id) => ID_PATTERN.test(id ?? ''))).slice(0, OFFICIAL_SEEDS);
  if (officialRefused || seeds.length === 0) return null;
  try {
    const page = await get(OFFICIAL_PATH, { seed_tracks: seeds.join(','), limit: OFFICIAL_LIMIT });
    const found = (page?.tracks ?? []).filter(isUsable);
    return found.length ? found : null;
  } catch (error) {
    officialRefused = true;
    log(`recommandations : route officielle refusée (${statusOf(error)}), tirage maison`);
    return null;
  }
}

// Les artistes les plus présents, tirés au sort avec leur nombre de titres pour poids : le tirage varie à chaque appel.
function drawArtists(tracks) {
  const counts = new Map();
  for (const artist of tracks.flatMap((track) => track.artists ?? [])) {
    if (ID_PATTERN.test(artist?.id ?? '')) counts.set(artist.id, (counts.get(artist.id) ?? 0) + 1);
  }
  const candidates = [...counts].sort((first, second) => second[1] - first[1]).slice(0, CANDIDATE_ARTISTS);
  const drawn = [];
  while (drawn.length < DRAWN_ARTISTS && candidates.length) {
    let ticket = Math.random() * candidates.reduce((sum, [, count]) => sum + count, 0);
    const index = candidates.findIndex(([, count]) => (ticket -= count) < 0);
    drawn.push(candidates.splice(Math.max(0, index), 1)[0][0]);
  }
  return drawn;
}

// Neuf appels au plus, l'un après l'autre : trois artistes, puis deux albums chacun.
async function homemade(tracks) {
  let artists = drawArtists(tracks);
  if (artists.length === 0) artists = shuffled((await loadTopArtists()).map((artist) => artist.id)).slice(0, DRAWN_ARTISTS);
  const found = [];
  for (const artistId of artists) {
    const page = await get(`/v1/artists/${artistId}/albums`, { include_groups: 'album,single', limit: ALBUM_PAGE });
    for (const album of shuffled((page?.items ?? []).filter((item) => ID_PATTERN.test(item?.id ?? ''))).slice(0, ALBUMS_PER_ARTIST)) {
      const content = await get(`/v1/albums/${album.id}/tracks`, { limit: TRACK_PAGE });
      found.push(...(content?.items ?? []).filter((track) => isUsable(track) && isSong(track)).map((track) => ({ ...track, album })));
    }
  }
  return found;
}

// Renvoie jusqu'à « count » titres absents de la playlist (par URI, et par couple titre + artiste pour écarter les rééditions)
// et pas encore proposés. La réserve de la playlist est gardée en mémoire : « Actualiser » ne relance des appels que quand elle est vide.
export async function recommend(playlistId, tracks, count, { exclude = [] } = {}) {
  const seen = shown.get(playlistId) ?? new Set();
  shown.set(playlistId, seen);
  const taken = new Set([...tracks, ...exclude].flatMap((track) => [track.uri, keyOf(track)]));
  const fits = (track) => !taken.has(track.uri) && !taken.has(keyOf(track)) && !seen.has(track.uri) && !seen.has(keyOf(track));
  let pool = (pools.get(playlistId) ?? []).filter(fits);
  if (pool.length < count) {
    const fresh = (await official(tracks)) ?? await homemade(tracks);
    const known = new Set(pool.flatMap((track) => [track.uri, keyOf(track)]));
    for (const track of shuffled(fresh)) {
      if (!fits(track) || known.has(track.uri) || known.has(keyOf(track))) continue;
      known.add(track.uri).add(keyOf(track));
      pool.push(track);
    }
  }
  const batch = pool.splice(0, count);
  for (const track of batch) seen.add(track.uri).add(keyOf(track));
  pools.set(playlistId, pool);
  log(`recommandations : ${batch.length} proposées, ${pool.length} en réserve`);
  return batch;
}

const RADIO_SIZE = 40;
const RADIO_GENRES = 2;
const SEARCH_PAGE = 10;

// Titres du même genre que l'artiste, par la recherche. Sans genre connu ou en cas de refus : rien, la radio s'en passe.
async function sameGenre(track) {
  const artistId = track.artists?.[0]?.id;
  if (!ID_PATTERN.test(artistId ?? '')) return [];
  try {
    const artist = await get(`/v1/artists/${artistId}`);
    const genres = shuffled((artist?.genres ?? []).filter((genre) => typeof genre === 'string')).slice(0, RADIO_GENRES);
    const found = [];
    for (const genre of genres) {
      const page = await get('/v1/search', { q: `genre:"${genre.replaceAll('"', '')}"`, type: 'track', limit: SEARCH_PAGE });
      found.push(...(page?.tracks?.items ?? []).filter(isUsable));
    }
    return found;
  } catch (error) {
    log(`radio : genres indisponibles (${statusOf(error)})`);
    return [];
  }
}

// Radio d'un titre : lui d'abord, puis les mêmes recommandations qu'en fin de playlist, complétées par son genre s'il en manque.
export async function radioFor(track) {
  if (!isUsable(track)) throw new Error('titre illisible');
  const nearby = await recommend(`radio ${track.uri}`, [track], RADIO_SIZE - 1);
  const filler = nearby.length < RADIO_SIZE - 1 ? shuffled(await sameGenre(track)) : [];
  const picked = [track];
  const uris = new Set([track.uri]);
  const keys = new Set([keyOf(track)]);
  for (const candidate of [...nearby, ...filler]) {
    if (uris.size >= RADIO_SIZE) break;
    if (uris.has(candidate.uri) || keys.has(keyOf(candidate))) continue;
    uris.add(candidate.uri);
    keys.add(keyOf(candidate));
    picked.push(candidate);
  }
  log(`radio : ${picked.length} titres, dont ${nearby.length} recommandés`);
  lastRadio = { seed: track, tracks: picked };
  return [...uris];
}

let lastRadio = null;

// Dernière radio lancée, pour l'afficher comme une playlist ; perdue à la fermeture de l'app.
export const currentRadio = () => lastRadio;
