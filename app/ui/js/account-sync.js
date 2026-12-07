import { request, log } from './bridge.js';
import * as player from './player.js';
import { getSettings, subscribe as watchEffects, update as setEffects } from './fx.js';
import { isSmartEnabled, setSmart, onSmartShuffle } from './smart-shuffle.js';

// Réglages de lecture partagés entre les ordinateurs d'un même compte Spotify, par le serveur du Jam :
// vitesse et effets, aléatoire par playlist, Mix et fondu. L'égaliseur, le mono et la balance restent propres à chaque machine.
const ENDPOINT = 'wss://jam.codealuxz.fr/jam';
const FX_KEYS = ['rate', 'preservePitch', 'bass', 'reverb', 'reverbSize', 'echo', 'echoTime', 'pan8d', 'pan8dPeriod', 'lowpass', 'punch', 'karaoke', 'lofi', 'width', 'vinyl'];
const SHUFFLE_SHARED_MAX = 300;
const SEND_DELAY_MS = 600;
const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 120000;
const ENABLED_KEY = 'spotirust.account-sync';

let socket = null;
let started = false;
let applying = false;
let lastShared = null;
let sendTimer = null;
let retryMs = RETRY_MIN_MS;
let retryTimer = null;
let enabled = localStorage.getItem(ENABLED_KEY) !== '0';

export const accountSyncEnabled = () => enabled;

// Coupée, la synchro ferme sa connexion : plus rien ne part vers le serveur, ni jeton ni réglage.
export function setAccountSync(value) {
  enabled = Boolean(value);
  localStorage.setItem(ENABLED_KEY, enabled ? '1' : '0');
  log(`synchro entre ordinateurs : ${enabled ? 'activée' : 'coupée'}`);
  clearTimeout(retryTimer);
  clearTimeout(sendTimer);
  retryMs = RETRY_MIN_MS;
  if (enabled) reconnect();
  else socket?.close();
}

function later() {
  clearTimeout(retryTimer);
  if (!enabled) return;
  retryTimer = setTimeout(reconnect, retryMs);
  retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
}

function snapshot() {
  const effects = getSettings();
  return {
    fx: Object.fromEntries(FX_KEYS.map((key) => [key, effects[key]])),
    mix: player.getState().mix,
    mixFade: player.getMixFade(),
    crossfade: player.getState().crossfade,
    crossfadeLength: player.getCrossfadeLength(),
    smart: isSmartEnabled(),
    shuffle: player.getShuffleSources().slice(-SHUFFLE_SHARED_MAX),
  };
}

function apply(prefs) {
  if (!prefs || typeof prefs !== 'object') return;
  applying = true;
  try {
    const effects = Object.fromEntries(FX_KEYS.filter((key) => key in (prefs.fx ?? {})).map((key) => [key, prefs.fx[key]]));
    setEffects(effects);
    if (typeof prefs.mix === 'boolean' && prefs.mix !== player.getState().mix) player.setMix(prefs.mix);
    if (typeof prefs.crossfade === 'boolean' && prefs.crossfade !== player.getState().crossfade) player.setCrossfade(prefs.crossfade);
    if (typeof prefs.mixFade === 'string') player.setMixFade(prefs.mixFade);
    if (typeof prefs.crossfadeLength === 'string') player.setCrossfadeLength(prefs.crossfadeLength);
    if (typeof prefs.smart === 'boolean') setSmart(prefs.smart);
    if (Array.isArray(prefs.shuffle)) player.replaceShuffleSources(prefs.shuffle.filter((key) => typeof key === 'string'));
  } finally {
    applying = false;
  }
  lastShared = JSON.stringify(snapshot());
  log('synchro : réglages reçus d’un autre ordinateur');
}

function share() {
  if (applying || socket?.readyState !== WebSocket.OPEN || lastShared === null) return;
  const prefs = snapshot();
  const serialized = JSON.stringify(prefs);
  if (serialized === lastShared) return;
  clearTimeout(sendTimer);
  sendTimer = setTimeout(() => {
    if (socket?.readyState !== WebSocket.OPEN) return;
    lastShared = serialized;
    socket.send(JSON.stringify({ t: 'prefs', prefs }));
  }, SEND_DELAY_MS);
}

function onMessage(event) {
  let message;
  try {
    message = JSON.parse(event.data);
  } catch {
    return;
  }
  if (message.t === 'account') {
    retryMs = RETRY_MIN_MS;
    // Premier ordinateur du compte à se connecter : ses réglages servent de départ.
    if (message.prefs) apply(message.prefs);
    else lastShared = '';
    log('synchro : relié aux autres ordinateurs du compte');
    share();
  } else if (message.t === 'prefs') {
    apply(message.prefs);
  } else if (message.t === 'error') {
    log(`synchro : refus du serveur (${message.code})`);
  }
}

async function connect() {
  if (!enabled || socket) return;
  const { token } = await request('token');
  if (!enabled) return;
  if (!token) throw new Error('jeton indisponible');
  lastShared = null;
  socket = new WebSocket(ENDPOINT);
  socket.addEventListener('open', () => socket.send(JSON.stringify({ t: 'account', token })));
  socket.addEventListener('message', onMessage);
  socket.addEventListener('close', () => {
    socket = null;
    lastShared = null;
    later();
  });
}

function reconnect() {
  connect().catch((error) => {
    log(`synchro : connexion impossible (${error.message})`);
    later();
  });
}

export function initAccountSync() {
  if (started) return;
  started = true;
  watchEffects(share);
  player.subscribe(share);
  onSmartShuffle(share);
  reconnect();
}
