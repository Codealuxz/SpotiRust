import { send } from './bridge.js';
import { pickImage, artistNames } from './dom.js';
import * as player from './player.js';

// Pastille native en haut à droite de l'écran, affichée à chaque changement de titre.
const STORAGE_KEY = 'spotirust.toast';
const COVER_SIZE = 128;
const DEFAULTS = { enabled: true, pinned: false, avoidFront: true };
// Les réglages enregistrés avant que « masquer au premier plan » devienne le défaut ne portent pas ce numéro.
const PREFS_VERSION = 2;

let lastUri = null;
let started = false;

function sanitize(raw) {
  const stored = raw && typeof raw === 'object' ? raw : {};
  const prefs = Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, typeof stored[key] === 'boolean' ? stored[key] : DEFAULTS[key]]));
  if (stored.version !== PREFS_VERSION) prefs.avoidFront = DEFAULTS.avoidFront;
  return prefs;
}

export function readToastPrefs() {
  try {
    return sanitize(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    return { ...DEFAULTS };
  }
}

function present(track, force = false) {
  send('toast_show', { force, title: track.name ?? '', artist: artistNames(track.artists), image: pickImage(track.album?.images, COVER_SIZE) ?? null });
}

export function writeToastPrefs(patch) {
  const next = sanitize({ ...readToastPrefs(), ...patch });
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...next, version: PREFS_VERSION }));
  send('toast_config', next);
  const { track } = player.getState();
  if (next.enabled && next.pinned && track) present(track);
  return next;
}

// Rejoue la pastille du titre en cours, pour juger du réglage sans attendre le prochain titre.
export function previewToast() {
  const { track } = player.getState();
  // Le test part des Paramètres, donc app au premier plan : il passe outre le masquage.
  if (track) present(track, true);
  return Boolean(track);
}

export function initToast() {
  if (started) return;
  started = true;
  send('toast_config', readToastPrefs());
  player.subscribe((state) => {
    const uri = state.track?.uri ?? null;
    if (uri === lastUri) return;
    lastUri = uri;
    const prefs = readToastPrefs();
    if (!prefs.enabled) return;
    if (!state.track) send('toast_clear');
    // Au lancement, le titre repris est en pause : rien à annoncer, sauf si la pastille reste affichée.
    else if (!state.paused || prefs.pinned) present(state.track);
  });
}
