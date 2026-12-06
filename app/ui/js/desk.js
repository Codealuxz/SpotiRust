// Lecteur de la barre des menus et raccourcis globaux : l'état part vers Rust, les actions en reviennent.
import { send, on, log } from './bridge.js';
import * as player from './player.js';
import { isLiked, onLikedChange } from './actions.js';
import { artistNames, pickImage } from './dom.js';

const PREFS_KEY = 'spotirust.desk';
const DEFAULTS = Object.freeze({ tray: true, hotkeys: true });
const COVER_PX = 120;
// Le mini-lecteur extrapole la position lui-même : on ne la renvoie que si elle s'écarte (saut, reprise).
const DRIFT_MS = 1500;

// ⌃⌥ sur macOS, Ctrl+Alt sous Windows : affiché tel quel dans les réglages.
export const GLOBAL_PREFIX = window.__platform === 'windows' ? ['Ctrl', 'Alt'] : ['⌃', '⌥'];
export const GLOBAL_SHORTCUTS = [
  { label: 'Lecture ou pause', key: 'Espace' },
  { label: 'Titre suivant', key: '→' },
  { label: 'Titre précédent', key: '←' },
  { label: 'Monter le volume', key: '↑' },
  { label: 'Baisser le volume', key: '↓' },
  { label: 'Aimer ou retirer le titre en cours', key: 'L' },
];

export function readDeskPrefs() {
  try {
    const stored = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null');
    return { tray: stored?.tray !== false, hotkeys: stored?.hotkeys !== false };
  } catch {
    return { ...DEFAULTS };
  }
}

export function writeDeskPrefs(patch) {
  const prefs = { ...readDeskPrefs(), ...patch };
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  send('desk', prefs);
  if (prefs.tray) pushState(true);
  return prefs;
}

let liked = false;
let lastUri = null;
let lastSent = '';
let sentPosition = 0;
let sentAt = 0;
let sentPlaying = false;

function pushState(force = false) {
  if (!readDeskPrefs().tray) return;
  const { track, paused } = player.getState();
  const message = { title: track?.name ?? '', artist: track ? artistNames(track.artists) : '', playing: Boolean(track) && !paused, liked: Boolean(track) && liked, cover: pickImage(track?.album?.images, COVER_PX) ?? '' };
  const key = JSON.stringify(message);
  const position = track ? player.currentPosition() : 0;
  const expected = sentPosition + (sentPlaying ? performance.now() - sentAt : 0);
  if (!force && key === lastSent && Math.abs(position - expected) < DRIFT_MS) return;
  lastSent = key;
  sentPosition = position;
  sentAt = performance.now();
  sentPlaying = message.playing;
  send('tray', { ...message, position, duration: player.getState().duration ?? 0 });
}

async function refreshLiked(uri) {
  liked = false;
  if (!uri?.startsWith('spotify:track:')) return;
  try {
    const value = await isLiked(uri);
    if (uri === lastUri) liked = value;
  } catch (error) {
    log(`barre des menus : état du like indisponible (${error.status ?? error.name})`);
  }
}

// `actions` : les mêmes fonctions que les raccourcis de la fenêtre, pour un comportement identique.
let deskActions = {};
let started = false;

export function initDesk(actions) {
  deskActions = actions;
  send('desk', readDeskPrefs());
  pushState(true);
  // Une reconnexion refait l'interface : les écouteurs, eux, ne doivent être posés qu'une fois.
  if (started) return;
  started = true;
  player.subscribe((state) => {
    const uri = state.track?.uri ?? null;
    if (uri !== lastUri) {
      lastUri = uri;
      refreshLiked(uri).then(() => pushState());
    }
    pushState();
  });
  onLikedChange(({ uri, liked: value }) => {
    if (uri !== lastUri) return;
    liked = value;
    pushState();
  });
  on('desk', ({ action }) => {
    const run = deskActions[action];
    if (!run) return;
    Promise.resolve(run()).catch((error) => log(`barre des menus : ${action} refusé (${error.status ?? error.name})`));
  });
}
