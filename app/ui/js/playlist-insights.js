import { get, post, del } from './api.js';
import { fetchGenres, stylesOf, STYLES } from './genres.js';

// Description générée et titres indisponibles d'une playlist, lus avec le pays du compte (« from_token ») :
// sans lui, Spotify ne dit pas quels titres sont grisés.
const PAGE = 50;
const SCAN_MAX = 1000;
const TRACK_FIELDS = 'uri,name,duration_ms,is_playable,artists(id,name),album(name,release_date)';
const FIELDS = `total,items(item(${TRACK_FIELDS}),track(${TRACK_FIELDS}))`;
const TRACK_URI = /^spotify:track:[0-9A-Za-z]{22}$/;
const DESCRIPTION_MAX = 300;
// Les genres sont demandés artiste par artiste : seuls les plus présents sont interrogés.
const GENRE_ARTISTS = 12;
const STYLE_SHARE = 0.15;
const DECADE_SHARE = 0.5;
const NAMED_ARTISTS = 3;
const UNAVAILABLE_MAX = 50;
const SEARCH_LIMIT = 10;

async function readEntries(playlistId) {
  const page = (offset) => get(`/v1/playlists/${playlistId}/items`, { limit: PAGE, offset, market: 'from_token', fields: FIELDS });
  const first = await page(0);
  const total = Math.min(Number.isFinite(first?.total) ? first.total : 0, SCAN_MAX);
  const offsets = [];
  for (let offset = PAGE; offset < total; offset += PAGE) offsets.push(offset);
  const pages = [first, ...await Promise.all(offsets.map(page))];
  return pages
    .flatMap((data) => data?.items ?? [])
    .map((entry, position) => ({ track: entry?.item ?? entry?.track, position }))
    .filter(({ track }) => TRACK_URI.test(track?.uri ?? ''));
}

function countBy(items, keyOf) {
  const counts = new Map();
  for (const item of items) {
    for (const key of keyOf(item)) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort((first, second) => second[1] - first[1]);
}

const joinFrench = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} et ${words.at(-1)}`);

function formatLength(milliseconds) {
  const minutes = Math.round(milliseconds / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h ${String(minutes % 60).padStart(2, '0')} min` : `${minutes} min`;
}

function eraOf(tracks) {
  const years = tracks.map((track) => Number.parseInt(track.album?.release_date?.slice(0, 4), 10)).filter((year) => year > 1900).sort((a, b) => a - b);
  if (!years.length) return null;
  const [[decade, count]] = countBy(years, (year) => [Math.floor(year / 10) * 10]);
  if (count / years.length >= DECADE_SHARE) return `surtout des années ${decade}`;
  const from = years[Math.floor(years.length * 0.1)];
  const to = years[Math.ceil(years.length * 0.9) - 1];
  return from === to ? `sortis en ${from}` : `sortis de ${from} à ${to}`;
}

async function stylesIn(tracks, artistRanking, isStale) {
  const artists = artistRanking.slice(0, GENRE_ARTISTS).map(([, entry]) => entry);
  await fetchGenres(artists, isStale);
  const labels = new Map(STYLES.map((style) => [style.id, style.short ?? style.label]));
  return countBy(tracks, (track) => stylesOf(track))
    .filter(([, count]) => count / tracks.length >= STYLE_SHARE)
    .slice(0, 2)
    .map(([id]) => labels.get(id));
}

export async function describePlaylist(playlistId, isStale = () => false) {
  const tracks = (await readEntries(playlistId)).map((entry) => entry.track);
  if (!tracks.length) return null;
  const ranking = countBy(tracks, (track) => (track.artists ?? []).filter((artist) => artist.id).map((artist) => artist.id));
  const byId = new Map(tracks.flatMap((track) => track.artists ?? []).map((artist) => [artist.id, artist]));
  const artistRanking = ranking.map(([id, count]) => [count, byId.get(id)]);
  const styles = await stylesIn(tracks, artistRanking, isStale).catch(() => []);
  const era = eraOf(tracks);
  const opening = [styles.length ? joinFrench(styles) : null, era].filter(Boolean).join(', ');
  const length = formatLength(tracks.reduce((sum, track) => sum + (track.duration_ms ?? 0), 0));
  const names = artistRanking.slice(0, NAMED_ARTISTS).map(([, artist]) => artist.name).filter(Boolean);
  const sentences = [
    opening ? `${opening.charAt(0).toUpperCase()}${opening.slice(1)}.` : null,
    `${tracks.length} titre${tracks.length > 1 ? 's' : ''}, ${length}.`,
    names.length ? `Avec ${joinFrench(names)}${ranking.length > names.length ? ' et d’autres' : ''}.` : null,
  ];
  return sentences.filter(Boolean).join(' ').slice(0, DESCRIPTION_MAX);
}

// Comparaison souple : accents, casse et mentions entre parenthèses ou après un tiret (« Remastered 2011 ») ignorés.
function plain(text) {
  return (text ?? '')
    .normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .replace(/\s+-\s+.*$/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export async function unavailableTracks(playlistId) {
  return (await readEntries(playlistId)).filter(({ track }) => track.is_playable === false).slice(0, UNAVAILABLE_MAX);
}

export async function playableVersion(track) {
  const artist = track.artists?.[0]?.name;
  if (!track.name || !artist) return null;
  const found = await get('/v1/search', { q: `track:${track.name} artist:${artist}`, type: 'track', limit: SEARCH_LIMIT, market: 'from_token' });
  const name = plain(track.name);
  const artistName = plain(artist);
  return (found?.tracks?.items ?? []).find((candidate) => candidate
    && candidate.uri !== track.uri
    && candidate.is_playable !== false
    && plain(candidate.name) === name
    && (candidate.artists ?? []).some((entry) => plain(entry.name) === artistName)) ?? null;
}

// La nouvelle version prend la place de l'ancienne : ajoutée juste devant elle, puis l'ancienne est retirée.
export async function replaceTrack(playlistId, { track, position }, replacement) {
  await post(`/v1/playlists/${playlistId}/items`, { body: { uris: [replacement.uri], position } });
  await del(`/v1/playlists/${playlistId}/items`, { body: { items: [{ uri: track.uri }] } });
}
