import { request } from './bridge.js';

// Toute la bibliothèque des likes (plus d'un millier de titres) : un seul exemplaire partagé par l'app,
// au lieu d'une copie par fonctionnalité, rendu au ramasse-miettes une fois que plus rien ne s'en sert.
const KEEP_MS = 90000;
let shared = null;
let dropTimer = 0;

// Appelé par actions.js à chaque like ou actualisation. L'abonnement ne se fait pas d'ici : actions.js charge
// déjà ce module par ses imports, et un appel pendant ce chargement planterait toute l'interface.
export function forgetLikedLibrary() {
  clearTimeout(dropTimer);
  shared = null;
}

// Titres jouables par URI, ou null si l'index n'a pas répondu. Le tableau est figé : le copier avant de le trier.
export function likedLibrary() {
  clearTimeout(dropTimer);
  if (!shared) {
    const pending = request('liked_all').then(
      (found) => (Array.isArray(found?.tracks) ? Object.freeze(found.tracks.filter((track) => typeof track?.uri === 'string')) : null),
      () => null,
    );
    pending.then((tracks) => {
      if (tracks === null && shared === pending) shared = null;
    });
    shared = pending;
  }
  dropTimer = setTimeout(forgetLikedLibrary, KEEP_MS);
  return shared;
}
