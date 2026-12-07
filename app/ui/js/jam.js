import { log } from './bridge.js';
import * as player from './player.js';
import { subscribe as watchEffects, update as setEffects } from './fx.js';

// Jam SpotiRust : un petit serveur relaie le titre, la position et la vitesse de l'hôte ;
// chaque participant lit le son avec son propre compte Spotify.
const ENDPOINT = 'wss://jam.codealuxz.fr/jam';
const TRACK_URI = /^spotify:track:[A-Za-z0-9]{22}$/;
const CLOCK_SAMPLES = 5;
const CLOCK_SAMPLE_MS = 350;
// En dessous, l'écart ne s'entend pas assez pour mériter la micro-coupure d'un saut.
const DRIFT_MS = 1200;
const SETTLE_MS = 1500;
const RECHECK_MS = 2200;
const START_TIMEOUT_MS = 5000;
const PAUSE_CONFIRM_MS = 700;
const CONNECT_TIMEOUT_MS = 8000;

export const JAM_IDLE = 'idle';
export const JAM_CONNECTING = 'connecting';
export const JAM_ON = 'on';

const listeners = new Set();
const jam = { status: JAM_IDLE, code: null, you: null, host: null, open: false, members: [], error: null };
let socket = null;
let clockOffset = 0;
let bestTrip = Infinity;
let effects = { rate: 1, pitch: true };
let lastSent = null;
let lastRemote = null;
let settlingUntil = 0;
let aligning = Promise.resolve();

const serverNow = () => Date.now() + clockOffset;
const canControl = () => jam.status === JAM_ON && (jam.open || jam.host === jam.you);
const expected = (state, at = serverNow()) => (state.paused ? state.position : state.position + (at - state.at) * state.rate);

function notify() {
  for (const listener of listeners) listener(getJam());
}

function getJam() {
  return { ...jam, members: jam.members.map((member) => ({ ...member })), isHost: jam.host === jam.you };
}

export function onJam(listener) {
  listeners.add(listener);
  listener(getJam());
  return () => listeners.delete(listener);
}

function say(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function reset(error = null) {
  socket = null;
  lastSent = null;
  lastRemote = null;
  bestTrip = Infinity;
  Object.assign(jam, { status: JAM_IDLE, code: null, you: null, host: null, open: false, members: [], error });
  notify();
}

function snapshot() {
  const state = player.getState();
  // Spotify remplace parfois un titre par son équivalent disponible dans le pays : c'est l'identifiant demandé
  // qui est partagé, le même pour tous les participants.
  const uri = state.track?.linkedUri ?? state.track?.uri;
  if (!uri || state.remote || !TRACK_URI.test(uri)) return null;
  return { uri, position: Math.round(player.currentPosition()), paused: state.paused, rate: effects.rate, pitch: effects.pitch };
}

const sameMoment = (left, right) => left.uri === right.uri && left.paused === right.paused && left.rate === right.rate && left.pitch === right.pitch && Math.abs(expected(left) - expected(right)) < DRIFT_MS;

function publish({ force = false } = {}) {
  if (!canControl() || performance.now() < settlingUntil) return;
  const now = snapshot();
  if (!now) return;
  const stamped = { ...now, at: serverNow() };
  // Ce que le Jam joue déjà n'est pas renvoyé : sinon deux participants se répondraient sans fin.
  if (!force && [lastSent, lastRemote].some((known) => known && sameMoment(known, stamped))) return;
  lastSent = stamped;
  say({ t: 'state', ...now });
}

function startsPlaying(uri) {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => finish(false), START_TIMEOUT_MS);
    const stop = player.subscribe((state) => {
      if ((state.track?.uri === uri || state.track?.linkedUri === uri) && !state.paused) finish(true);
    });
    function finish(started) {
      clearTimeout(timeout);
      queueMicrotask(() => stop());
      resolve(started);
    }
  });
}

async function realign(remote) {
  if (remote !== lastRemote) return;
  const state = player.getState();
  const mine = state.track?.uri;
  if (mine !== remote.uri && state.track?.linkedUri !== remote.uri) {
    const started = startsPlaying(remote.uri);
    await player.play({ uris: [remote.uri], positionMs: Math.round(expected(remote)) });
    // Tant que le titre charge, le lecteur se dit en pause : agir avant qu'il joue le couperait pour de bon.
    if ((await started) && remote.paused && remote === lastRemote) await player.toggle();
    return;
  }
  if (Math.abs(player.currentPosition() - expected(remote)) > DRIFT_MS) await player.seek(Math.round(expected(remote)));
  // Juste après un saut ou un chargement, le lecteur passe brièvement par « en pause » : l'écart doit durer pour compter.
  if (player.getState().paused === remote.paused) return;
  await new Promise((done) => setTimeout(done, PAUSE_CONFIRM_MS));
  if (remote === lastRemote && player.getState().paused !== remote.paused) await player.toggle();
}

function follow(remote) {
  lastRemote = remote;
  settlingUntil = Infinity;
  if (remote.rate !== effects.rate || remote.pitch !== effects.pitch) setEffects({ rate: remote.rate, preservePitch: remote.pitch });
  // Un seul alignement à la fois, dans l'ordre d'arrivée : deux lectures lancées de front se marcheraient dessus.
  const run = () => {
    aligning = aligning
      .then(() => realign(remote))
      .catch((error) => log(`jam : synchro en échec (${error?.name ?? 'inconnue'})`))
      .then(() => {
        if (remote === lastRemote) settlingUntil = performance.now() + SETTLE_MS;
      });
  };
  run();
  // Le chargement d'un titre prend un temps variable : un second passage rattrape l'écart restant.
  setTimeout(run, RECHECK_MS);
}

function sampleClock() {
  say({ t: 'ping', at: performance.now() });
}

function onPong(message) {
  const trip = performance.now() - message.at;
  if (!(trip >= 0) || trip > bestTrip) return;
  // L'aller-retour le plus court est celui où la mesure de l'heure du serveur est la plus juste.
  bestTrip = trip;
  clockOffset = message.now + trip / 2 - Date.now();
}

function onRoster(message) {
  Object.assign(jam, { host: message.host, open: message.open, members: message.members });
  notify();
}

const handlers = {
  room(message) {
    Object.assign(jam, { status: JAM_ON, code: message.code, you: message.you, error: null });
    onRoster(message);
    log(`jam : rejoint, ${message.members.length} participant(s)`);
    if (message.state && message.state.by !== jam.you) follow(message.state);
    else publish({ force: true });
  },
  members: onRoster,
  state(message) {
    if (TRACK_URI.test(message.uri)) follow(message);
  },
  pong: onPong,
  // Le rythme vient du serveur : fenêtre masquée, WebKit suspend les minuteries de la page, pas ses messages.
  sync() {
    sampleClock();
    if (jam.host === jam.you && !player.getState().paused) publish({ force: true });
  },
  error(message) {
    if (jam.status === JAM_CONNECTING) socket?.close();
    jam.error = message.code;
    notify();
  },
  closed() {
    jam.error = 'idle';
  },
  left() {},
};

function connect(first) {
  if (socket) return;
  Object.assign(jam, { status: JAM_CONNECTING, error: null });
  notify();
  const link = new WebSocket(ENDPOINT);
  socket = link;
  const patience = setTimeout(() => link.readyState !== WebSocket.OPEN && link.close(), CONNECT_TIMEOUT_MS);
  link.addEventListener('open', () => {
    clearTimeout(patience);
    say(first);
    sampleClock();
    for (let sample = 1; sample < CLOCK_SAMPLES; sample += 1) setTimeout(sampleClock, sample * CLOCK_SAMPLE_MS);
  });
  link.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    handlers[message?.t]?.(message);
  });
  link.addEventListener('close', () => {
    clearTimeout(patience);
    if (socket !== link) return;
    const error = jam.error ?? (jam.status === JAM_ON ? 'lost' : 'unreachable');
    log(`jam : fermé (${error})`);
    reset(error);
  });
}

export function createJam(name) {
  connect({ t: 'create', name });
}

export function joinJam(code, name) {
  connect({ t: 'join', code, name });
}

export function leaveJam() {
  if (!socket) return;
  const link = socket;
  say({ t: 'leave' });
  socket = null;
  link.close();
  reset();
}

export function setJamOpen(open) {
  say({ t: 'open', open });
}

player.subscribe(() => publish());
watchEffects((settings) => {
  const next = { rate: settings.rate, pitch: settings.preservePitch };
  const changed = next.rate !== effects.rate || next.pitch !== effects.pitch;
  effects = next;
  if (changed) publish();
});
