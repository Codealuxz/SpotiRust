import { log, request } from './bridge.js';

// Styles des artistes, lus sur Deezer (Spotify n'en renvoie plus) et gardés ici : le disque garde aussi chaque réponse côté natif, un artiste n'est donc demandé au service qu'une seule fois.
const STORAGE_KEY = 'spotirust.genres';
const KEEP_MS = 365 * 24 * 60 * 60 * 1000;
// Le filtre par style des titres likés a besoin de tous leurs artistes, pas seulement des derniers visités.
const MAX_KEPT = 3000;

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
  families.delete(artist.id);
  save();
}

// Demande les artistes manquants un par un (les services limitent le rythme) et dit s'il y a du nouveau.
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

// Grandes familles : les genres de Deezer sont déjà traduits dans ces mots (« french hip hop », « pop rap ») pour servir de filtre tels quels.
export const STYLES = [
  { id: 'rap', label: 'Rap', words: ['rap', 'hip hop', 'trap', 'drill', 'grime'] },
  { id: 'pop', label: 'Pop', words: ['pop', 'synthpop', 'electropop', 'hyperpop'] },
  { id: 'rock', label: 'Rock', words: ['rock', 'punk', 'grunge', 'emo', 'shoegaze', 'new wave', 'britpop'] },
  { id: 'electro', label: 'Électro', words: ['electronic', 'electro', 'electronica', 'house', 'techno', 'edm', 'dance', 'dubstep', 'drum and bass', 'trance', 'synthwave', 'hardstyle', 'garage', 'ambient', 'downtempo', 'idm', 'breakbeat', 'phonk', 'eurodance', 'future bass', 'electropop'] },
  { id: 'rnb', label: 'R&B et soul', short: 'R&B', words: ['r&b', 'rnb', 'soul', 'funk', 'disco', 'motown'] },
  { id: 'metal', label: 'Metal', words: ['metal', 'metalcore', 'deathcore', 'djent'] },
  { id: 'chanson', label: 'Chanson', words: ['chanson', 'variété française', 'variete francaise'] },
  { id: 'latin', label: 'Latino', words: ['latin', 'latino', 'reggaeton', 'salsa', 'bachata', 'cumbia', 'flamenco'] },
  { id: 'afro', label: 'Afro', words: ['afrobeats', 'afrobeat', 'afro', 'afropop', 'amapiano', 'zouk'] },
  { id: 'reggae', label: 'Reggae', words: ['reggae', 'dancehall', 'ska', 'dub'] },
  { id: 'jazz', label: 'Jazz et blues', short: 'Jazz', words: ['jazz', 'blues', 'swing', 'bossa nova'] },
  { id: 'folk', label: 'Folk et country', short: 'Folk', words: ['folk', 'country', 'americana', 'bluegrass', 'singer songwriter'] },
  { id: 'classical', label: 'Classique et B.O.', short: 'Classique', words: ['classical', 'orchestral', 'opera', 'baroque', 'soundtrack', 'score'] },
];

const families = new Map();

function familiesIn(genres) {
  // Mots entiers seulement : « dub » ne doit pas attraper « dubstep ».
  const padded = genres.map((genre) => ` ${genre.toLowerCase().replaceAll('-', ' ')} `);
  return STYLES.filter((style) => style.words.some((word) => padded.some((genre) => genre.includes(` ${word} `)))).map((style) => style.id);
}

function familiesOf(artistId) {
  if (!families.has(artistId)) families.set(artistId, familiesIn(known.get(artistId)?.genres ?? []));
  return families.get(artistId);
}

const named = new Map();

// Familles d'un artiste connu par son seul nom (l'historique d'écoute ne garde pas d'identifiant) ; « null » si le service n'a pas répondu.
export async function familiesByName(name) {
  if (named.has(name)) return named.get(name);
  const reply = await request('genres', { name });
  if (reply?.status !== 'ok') return null;
  const found = familiesIn(reply.genres.filter((genre) => typeof genre === 'string'));
  named.set(name, found);
  return found;
}

export const stylesOf = (track) => new Set((track.artists ?? []).flatMap((artist) => familiesOf(artist.id)));
export const hasGenres = (artist) => known.has(artist?.id);
