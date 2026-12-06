// Titres que l'utilisateur sort de ses recommandations : ni leur artiste ni eux ne nourrissent plus les Découvertes,
// et ListenBrainz reçoit un « je n'aime pas » (score −1). Spotify n'offre aucune API pour son propre profil de goût.
import { request, send, log } from './bridge.js';

const STORE_KEY = 'spotirust-excluded';

let excluded = {};
const ready = request('store_get', { key: STORE_KEY })
  .then((stored) => { excluded = stored && typeof stored === 'object' ? stored : {}; })
  .catch((error) => log(`exclusions illisibles : ${error.message}`));

export const isExcluded = (uri) => Boolean(uri && excluded[uri]);

export async function excludedArtists() {
  await ready;
  return new Set(Object.values(excluded).map((entry) => entry.artist).filter(Boolean));
}

export async function excludedUris() {
  await ready;
  return new Set(Object.keys(excluded));
}

async function tellListenbrainz(entry, score) {
  const reply = await request('listenbrainz_feedback', { tracks: [{ artist: entry.artist, track: entry.title }], score }).catch(() => null);
  if (reply?.error && reply.error !== 'not_linked') log(`listenbrainz : avis non transmis (${reply.error.slice(0, 40)})`);
  return Boolean(reply?.sent);
}

// Renvoie vrai si ListenBrainz a pris l'avis en compte.
export async function setExcluded(track, value) {
  await ready;
  const uri = track?.uri;
  if (!uri) return false;
  const entry = { artist: track.artists?.[0]?.name ?? '', title: track.name ?? '', at: Date.now() };
  if (value) excluded[uri] = entry;
  else delete excluded[uri];
  send('store_put', { key: STORE_KEY, value: excluded });
  return tellListenbrainz(entry, value ? -1 : 0);
}
