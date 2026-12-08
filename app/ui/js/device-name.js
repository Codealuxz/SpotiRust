import { request, log } from './bridge.js';

// Nom de l'ordinateur sur les autres appareils (Spotify Connect, iPhone) : le dossier utilisateur suivi de « SpotiRust ».
const SUFFIX = 'SpotiRust';
const MAX_LENGTH = 48;
// Sans réponse de la coque, le lecteur Spotify ne doit pas attendre : il démarre sous le nom court.
const ANSWER_TIMEOUT_MS = 2000;

let pending = null;

function folderName() {
  const timeout = new Promise((resolve) => setTimeout(() => resolve({ name: null, late: true }), ANSWER_TIMEOUT_MS));
  return Promise.race([request('device_name'), timeout]);
}

export function deviceName() {
  pending ??= folderName().then(({ name, late }) => {
    if (late) log('nom de l’appareil : pas de réponse, nom court gardé');
    return typeof name === 'string' && name.trim() ? `${name.trim()} ${SUFFIX}`.slice(0, MAX_LENGTH) : SUFFIX;
  });
  return pending;
}
