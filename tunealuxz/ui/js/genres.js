import { log, request } from './bridge.js';

// Styles des artistes, lus sur MusicBrainz (Spotify n'en renvoie plus) et gardés ici : un artiste n'est demandé qu'une fois par mois.
const STORAGE_KEY = 'spotirust.genres';
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_KEPT = 400;

function load() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {};
    const now = Date.now();
    return new Map(Object.entries(stored).filter(([, entry]) => Array.isArray(entry?.genres) && now - entry.at < KEEP_MS));
  } catch {
    localStorage.removeItem(STORAGE_KEY);
    return new Map();
  }
}

const known = load();
const asking = new Map();

function save() {
  const kept = [...known].slice(-MAX_KEPT);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch (error) {
    log(`styles : non enregistrés (${error.name})`);
  }
}

// Complète les artistes déjà connus, sans rien demander au réseau.
export function applyGenres(artists) {
  for (const artist of artists) {
    if (!artist.genres?.length && known.has(artist.id)) artist.genres = [...known.get(artist.id).genres];
  }
}

async function ask(artist) {
  const reply = await request('genres', { name: artist.name });
  // Un échec n'est pas gardé : l'artiste sera redemandé à la prochaine visite.
  if (reply?.status !== 'ok') return;
  known.set(artist.id, { genres: reply.genres.filter((genre) => typeof genre === 'string'), at: Date.now() });
  save();
}

// Demande les artistes manquants un par un (le service n'accepte qu'une requête par seconde) et dit s'il y a du nouveau.
export async function fetchGenres(artists, isStale) {
  const before = known.size;
  const missing = artists.filter((artist) => typeof artist?.id === 'string' && artist.name && !artist.genres?.length && !known.has(artist.id));
  for (const artist of missing) {
    if (isStale()) return false;
    if (!asking.has(artist.id)) asking.set(artist.id, ask(artist).finally(() => asking.delete(artist.id)));
    await asking.get(artist.id);
  }
  applyGenres(artists);
  return known.size > before;
}
