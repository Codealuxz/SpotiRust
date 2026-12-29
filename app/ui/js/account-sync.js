import { request, log } from './bridge.js';
import * as player from './player.js';
import { getSettings, subscribe as watchEffects, update as setEffects, effectiveRate } from './fx.js';
import { deviceName } from './device-name.js';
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
const DEVICE_ID_KEY = 'spotirust.device-id';
const ANNOUNCE_DELAY_MS = 400;
const ANNOUNCE_REFRESH_MS = 30000;
// Écart toléré entre la position annoncée (extrapolée) et la vraie avant de réannoncer : au-delà, c'est un saut dans le titre.
const SEEK_TOLERANCE_MS = 2500;
const ACCOUNT_REFUSALS = new Set(['account_refused', 'full_server', 'full_account']);
const MEDIA_URI = /^spotify:(track|episode):[A-Za-z0-9]{22}$/;

let socket = null;
let started = false;
let applying = false;
let lastShared = null;
let sendTimer = null;
let retryMs = RETRY_MIN_MS;
let retryTimer = null;
let enabled = localStorage.getItem(ENABLED_KEY) !== '0';
let announceTimer = null;
let lastAnnounce = null;
// Autres appareils SpotiRust du compte (iPhone, autres ordinateurs) et ce qu'ils jouent.
let others = [];
let othersPlaying = '';
const deviceListeners = new Set();

function ownDeviceId() {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

export const spotiRustDevices = () => others;

export function onSpotiRustDevices(listener) {
  deviceListeners.add(listener);
  return () => deviceListeners.delete(listener);
}

// La position de chaque appareil est datée par le serveur : elle est ramenée à l'horloge de cette page.
function receiveDevices(devices, serverNow) {
  const mine = ownDeviceId();
  const receivedAt = performance.now();
  const list = Array.isArray(devices) ? devices : [];
  others = list.filter((device) => device && typeof device.id === 'string' && device.id !== mine).map((device) => ({
    ...device,
    seenAt: receivedAt - Math.max(0, (Number(serverNow) || 0) - (Number(device.at) || 0)),
  }));
  for (const listener of deviceListeners) listener(others);
  // Un autre ordinateur du compte change de titre ou se met en pause : relu tout de suite, sans attendre le sondage.
  const playing = JSON.stringify(others.filter((device) => device.connectId).map((device) => [device.id, device.track?.uri ?? null, device.paused]));
  if (playing === othersPlaying) return;
  othersPlaying = playing;
  if (!document.hidden) player.followRemote();
}

function clearDevices() {
  if (others.length === 0) return;
  others = [];
  for (const listener of deviceListeners) listener(others);
}

function nowPlaying() {
  const state = player.getState();
  const track = state.track;
  if (!track || state.pending || state.remote || !MEDIA_URI.test(track.uri ?? '')) return { track: null, paused: true, position: 0 };
  const images = track.album?.images ?? [];
  const image = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0)).find((item) => /^https:\/\//.test(item?.url ?? ''))?.url ?? null;
  return {
    track: {
      uri: track.uri,
      name: String(track.name ?? '').slice(0, 200),
      artists: (track.artists ?? []).map((artist) => artist.name).filter(Boolean).join(', ').slice(0, 300),
      image,
      duration: Math.max(0, Math.round(state.duration || 0)),
    },
    paused: Boolean(state.paused),
    position: Math.max(0, Math.round(player.currentPosition() || 0)),
  };
}

async function announce() {
  clearTimeout(announceTimer);
  announceTimer = null;
  if (socket?.readyState !== WebSocket.OPEN || lastShared === null) return;
  const playing = nowPlaying();
  const rate = playing.paused ? 1 : Math.min(4, Math.max(0.25, Number(effectiveRate()) || 1));
  const message = { t: 'device', id: ownDeviceId(), name: await deviceName(), kind: 'computer', connectId: player.getState().deviceId ?? null, ...playing, rate };
  if (socket?.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify(message));
  lastAnnounce = { key: announceKey(message), position: message.position, rate, paused: message.paused, at: performance.now() };
  if (!message.paused) announceTimer = setTimeout(announce, ANNOUNCE_REFRESH_MS);
}

const announceKey = (message) => JSON.stringify([message.connectId, message.track?.uri ?? null, message.paused, message.track?.duration ?? 0]);

// Appelée à chaque changement du lecteur : n'annonce que ce qui compte (titre, pause, saut dans le titre).
function maybeAnnounce() {
  if (socket?.readyState !== WebSocket.OPEN || lastShared === null) return;
  const playing = nowPlaying();
  const key = announceKey({ connectId: player.getState().deviceId ?? null, ...playing });
  let changed = !lastAnnounce || key !== lastAnnounce.key;
  if (!changed && !playing.paused) {
    const expected = lastAnnounce.position + (performance.now() - lastAnnounce.at) * lastAnnounce.rate;
    changed = Math.abs(expected - playing.position) > SEEK_TOLERANCE_MS;
  }
  if (!changed) return;
  clearTimeout(announceTimer);
  announceTimer = setTimeout(announce, ANNOUNCE_DELAY_MS);
}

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
    receiveDevices(message.devices, message.now);
    // Premier ordinateur du compte à se connecter : ses réglages servent de départ.
    if (message.prefs) apply(message.prefs);
    else lastShared = '';
    log('synchro : relié aux autres ordinateurs du compte');
    share();
    lastAnnounce = null;
    announce();
  } else if (message.t === 'prefs') {
    apply(message.prefs);
  } else if (message.t === 'devices') {
    receiveDevices(message.devices, message.now);
  } else if (message.t === 'error') {
    log(`synchro : refus du serveur (${message.code})`);
    // Compte non vérifié (Spotify saturé, jeton périmé) : la connexion est refermée pour retenter plus tard.
    if (ACCOUNT_REFUSALS.has(message.code)) socket?.close();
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
    lastAnnounce = null;
    clearTimeout(announceTimer);
    clearDevices();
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
  player.subscribe(maybeAnnounce);
  onSmartShuffle(share);
  reconnect();
}
