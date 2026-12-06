import { likedLibrary } from './liked-library.js';
import { playlistIndex } from './actions.js';
import { log } from './bridge.js';

// Rewind Machine : ce que tu écoutais un mois donné, d'après tes données locales uniquement.
// Les titres likés ce mois-là (index des likes) et ceux ajoutés à tes playlists ce mois-là (index des playlists).
const STORAGE_KEY = 'spotirust.rewind';
export const MONTHS = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];

const monthKey = (year, month) => `${year}-${String(month + 1).padStart(2, '0')}`;

export function readPeriod() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (Number.isInteger(stored?.year) && Number.isInteger(stored?.month)) return stored;
  } catch (error) {
    log(`période de Rewind Machine illisible (${error.name})`);
  }
  // Par défaut : il y a un an, jour pour jour.
  const now = new Date();
  return { year: now.getFullYear() - 1, month: now.getMonth() };
}

export function writePeriod(period) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(period));
}

export const periodLabel = ({ year, month }) => `${MONTHS[month]} ${year}`;

function fromIndex([uri, addedAt, name, durationMs, artists, album]) {
  const [albumId, albumName, image] = album ?? [];
  return {
    uri,
    name,
    duration_ms: durationMs,
    added_at: addedAt,
    artists: (artists ?? []).map(([id, artistName]) => ({ id, name: artistName })),
    album: { id: albumId, name: albumName, images: image ? [{ url: image }] : [] },
  };
}

// Titres du mois, du plus ancien ajout au plus récent, sans doublon ; et l'année du plus ancien ajout connu.
export async function rewindTracks({ year, month }) {
  const key = monthKey(year, month);
  const [liked, index] = await Promise.all([likedLibrary().then((tracks) => tracks ?? []), playlistIndex({ soon: true })]);
  const found = new Map();
  let firstYear = year;
  const consider = (track) => {
    const added = track.added_at?.slice(0, 7);
    if (!added) return;
    firstYear = Math.min(firstYear, Number(added.slice(0, 4)) || firstYear);
    if (added === key && !found.has(track.uri)) found.set(track.uri, track);
  };
  for (const track of liked) consider(track);
  for (const playlist of Object.values(index)) {
    for (const entry of playlist.entries ?? []) consider(fromIndex(entry));
  }
  const tracks = [...found.values()].sort((first, second) => (first.added_at < second.added_at ? -1 : first.added_at > second.added_at ? 1 : 0));
  return { tracks, firstYear };
}
