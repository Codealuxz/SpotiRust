import { log, send, on, request } from './bridge.js';
import { IS_MAC } from './platform.js';

const STORAGE_KEY = 'spotirust.fx';
const COMMAND = 'spotirust:fx';
const STATUS = 'spotirust:fx-status';
const SAVE_DELAY_MS = 300;
const NATIVE_DELAY_MS = 40;
const GAIN_STEP = 0.5;
const METER_BANDS = 3;
const STATE_VERSION = 3;
// La réverbération du moteur est dix fois trop forte à pleine course : le curseur n'en envoie qu'un dixième.
const REVERB_SCALE = 0.1;
// Le Mix ralentit au plus de 10 % pour caler un titre, et accélère jusqu'à l'avance de lecture d'un enchaînement.
const TRANSITION_RATE_LIMITS = [0.9, 1.5];
const AHEAD_FACTOR = 1.5;
const FRAME_RATE_MAX = 2;
const RATE_TOLERANCE = 0.001;
// Chaque changement de vitesse coupe WebKit un instant : quand le moteur natif rend la vitesse, WebKit ne suit
// le curseur qu'une fois celui-ci posé, et la réserve du moteur couvre son silence. Geste qui dure : au pire toutes les SOURCE_MAX_WAIT_MS pendant un geste qui dure.
const SOURCE_SETTLE_MS = 250;
const SOURCE_MAX_WAIT_MS = 1500;
// État du moteur audio natif → état affiché et, s'il est indisponible, la raison.
const NATIVE_STATES = {
  off: { audio: 'idle', reason: null },
  waiting: { audio: 'probing', reason: null },
  ok: { audio: 'ok', reason: null },
  denied: { audio: 'blocked', reason: 'denied' },
  unsupported: { audio: 'blocked', reason: 'unsupported' },
  failed: { audio: 'error', reason: null },
};

export const BAND_COUNTS = [4, 8, 12];
const BAND_LAYOUTS = {
  4: [80, 400, 2000, 10000],
  8: [60, 150, 400, 1000, 2400, 6000, 12000, 16000],
  12: [30, 60, 120, 250, 500, 1000, 2000, 4000, 6000, 8000, 12000, 16000],
};
const DEFAULT_BAND_COUNT = 8;
// Normalisation : force envoyée au moteur pour chaque niveau. Moyen par défaut : le niveleur est lent, il ne touche pas aux nuances.
export const NORMALIZE_LEVELS = [
  { id: 'off', label: 'Désactivée', strength: 0 },
  { id: 'low', label: 'Faible', strength: 0.33 },
  { id: 'medium', label: 'Moyenne', strength: 0.66 },
  { id: 'high', label: 'Forte', strength: 1 },
];
const DEFAULT_NORMALIZE = 'medium';

export const RANGES = {
  rate: { min: 0.75, max: 1.5, neutral: 1 },
  bass: { min: 0, max: 15, neutral: 0 },
  reverb: { min: 0, max: 1, neutral: 0 },
  reverbSize: { min: 0.5, max: 6, neutral: 2.5 },
  echo: { min: 0, max: 1, neutral: 0 },
  echoTime: { min: 0.08, max: 0.8, neutral: 0.3 },
  pan8d: { min: 0, max: 1, neutral: 0 },
  pan8dPeriod: { min: 3, max: 20, neutral: 9 },
  lowpass: { min: 0, max: 1, neutral: 0 },
  punch: { min: 0, max: 1, neutral: 0 },
  karaoke: { min: 0, max: 1, neutral: 0 },
  lofi: { min: 0, max: 1, neutral: 0 },
  width: { min: -1, max: 1, neutral: 0 },
  vinyl: { min: 0, max: 1, neutral: 0 },
  gain: { min: -12, max: 12, neutral: 0 },
  balance: { min: -1, max: 1, neutral: 0 },
};
const NUMERIC_KEYS = ['rate', 'bass', 'reverb', 'reverbSize', 'echo', 'echoTime', 'pan8d', 'pan8dPeriod', 'lowpass', 'punch', 'karaoke', 'lofi', 'width', 'vinyl'];
// Réglages qui passent par le traitement du son ; la vitesse et la hauteur n'en dépendent pas.
const AUDIO_KEYS = ['bass', 'reverb', 'echo', 'pan8d', 'lowpass', 'punch', 'karaoke', 'lofi', 'width', 'vinyl'];
const NATIVE_KEYS = NUMERIC_KEYS.filter((key) => key !== 'rate');

// Courbes en points [fréquence, gain dB], interpolées pour n'importe quel nombre de bandes.
export const EQ_PRESETS = [
  { id: 'flat', name: 'Plat', curve: [] },
  { id: 'bass', name: 'Graves', curve: [[30, 7], [60, 6], [120, 4], [250, 1.5], [500, 0], [16000, 0]] },
  { id: 'treble', name: 'Aigus', curve: [[30, 0], [2000, 0], [4000, 2], [8000, 4.5], [16000, 6]] },
  { id: 'vocal', name: 'Voix', curve: [[30, -3], [120, -2], [500, 1.5], [1000, 3.5], [3000, 4], [6000, 1.5], [16000, -1]] },
  { id: 'v', name: 'En V', curve: [[30, 6], [120, 3.5], [500, -1], [1000, -2.5], [3000, -1], [8000, 3.5], [16000, 6]] },
  { id: 'rock', name: 'Rock', curve: [[30, 4], [120, 2.5], [500, -1.5], [1000, -0.5], [3000, 2], [8000, 3.5], [16000, 4]] },
  { id: 'electro', name: 'Électro', curve: [[30, 6], [60, 5], [250, 0], [1000, -1], [4000, 2], [16000, 4.5]] },
];

// Chaque préréglage règle aussi l'égaliseur : un mix est un son complet, pas seulement des effets.
const WARM_EQ = [[30, 2], [120, 2.5], [500, 0.5], [2000, -1], [6000, -2.5], [16000, -4]];
const BRIGHT_EQ = [[30, 0], [500, -1], [2000, 1], [6000, 3], [16000, 4]];
const MUFFLED_EQ = [[30, 3], [250, 2], [1000, -3], [4000, -8], [16000, -12]];
export const PRESETS = [
  { id: 'normal', name: 'Normal', values: {} },
  { id: 'slowed', name: 'Slowed + Reverb', values: { rate: 0.85, preservePitch: false, reverb: 0.38, reverbSize: 3.8, bass: 4, lowpass: 0.15 } },
  { id: 'spedup', name: 'Sped up', values: { rate: 1.2, preservePitch: false, punch: 0.35, width: 0.2 }, eq: BRIGHT_EQ },
  { id: 'nightcore', name: 'Nightcore', values: { rate: 1.3, preservePitch: false, punch: 0.3, width: 0.35, reverb: 0.08, reverbSize: 1.4 }, eq: [[30, 2], [120, 1.5], [1000, 0], [4000, 2.5], [16000, 3.5]] },
  { id: 'bass', name: 'Bass boosté', values: { bass: 8, punch: 0.45 }, eq: [[30, 4], [60, 3.5], [120, 1.5], [250, -1], [500, -1.5], [2000, 0], [16000, 1]] },
  { id: 'club', name: 'Club', values: { punch: 0.75, bass: 4, width: 0.35, reverb: 0.07, reverbSize: 1.5 }, eq: [[30, 5], [120, 3], [500, -1.5], [1000, -2], [3000, -0.5], [8000, 3], [16000, 4.5]] },
  { id: 'lofi', name: 'Lo-fi chill', values: { rate: 0.92, preservePitch: false, lofi: 0.3, vinyl: 0.45, lowpass: 0.3, reverb: 0.16, reverbSize: 2.6, width: -0.2 }, eq: WARM_EQ },
  { id: 'vinyl', name: 'Vieux vinyle', values: { vinyl: 0.65, lowpass: 0.12, width: -0.3 }, eq: WARM_EQ },
  { id: 'concert', name: 'En concert', values: { reverb: 0.42, reverbSize: 4.2, width: 0.5, echo: 0.05, echoTime: 0.09, punch: 0.25 }, eq: [[30, 2], [250, 0], [2000, 1], [8000, 1.5], [16000, 0]] },
  { id: 'nextdoor', name: 'Soirée d’à côté', values: { lowpass: 0.72, bass: 6, reverb: 0.25, reverbSize: 2.2, width: -0.6 }, eq: MUFFLED_EQ },
  { id: 'underwater', name: 'Sous l’eau', values: { rate: 0.95, preservePitch: false, lowpass: 0.88, reverb: 0.32, reverbSize: 3.2, bass: 3, pan8d: 0.25, pan8dPeriod: 14 }, eq: MUFFLED_EQ },
  { id: '8d', name: '8D', values: { pan8d: 0.9, pan8dPeriod: 8, reverb: 0.18, reverbSize: 2.8, width: 0.2 } },
  { id: 'karaoke', name: 'Karaoké', values: { karaoke: 1, reverb: 0.12, reverbSize: 2 } },
  { id: 'gameboy', name: '8-bit', values: { lofi: 0.8, width: -0.5, punch: 0.2 }, eq: [[30, -4], [250, 0], [1000, 3], [4000, 2], [16000, -3]] },
  { id: 'radio', name: 'Vieille radio', values: { lowpass: 0.5, width: -1, lofi: 0.15, echo: 0.06, echoTime: 0.11 }, eq: [[30, -12], [250, -5], [1000, 4], [3000, 3.5], [5000, -5], [16000, -12]] },
];

const MIXES_KEY = 'spotirust.mixes';
const EQ_PRESETS_KEY = 'spotirust.eq-presets';
const EQ_PRESET_LIMIT = 12;
const MIX_NAME_LIMIT = 32;
const MIX_LIMIT = 24;

const listeners = new Set();
const levelListeners = new Set();
// Le fond du plein écran suit le niveau sonore, même si l'utilisateur a coupé les barres de niveau.
const pulseListeners = new Set();
const tempoListeners = new Set();
const rateListeners = new Set();
const rateShiftListeners = new Set();
let mixEngine = false;
let pluginEffects = false;
let musicHaptics = { on: false, full: true, delay: 0, power: 1 };
// Une app pas encore reconstruite ignore les demandes d'enchaînement : seule la réception d'un tempo prouve que le moteur les connaît.
let transitionsSupported = false;
const status = { linked: false, audio: 'idle', reason: null, rate: null };
const state = load();
let saveTimer = null;
let nativeTimer = null;
let playing = false;
let comparing = false;
// Écart de tempo passager pendant un enchaînement du Mix : jamais enregistré, jamais montré dans les réglages.
let transitionRate = 1;
let vinylVolume = 1;
// Vitesse demandée à WebKit quand le moteur natif rend celle du curseur.
let sourceRate = 1;
let sourceTimer = null;
let sourceAskedAt = null;

function zeros(count) {
  return new Array(count).fill(0);
}

function neutralState() {
  const values = Object.fromEntries(NUMERIC_KEYS.map((key) => [key, RANGES[key].neutral]));
  // enhance (qualité du son) ne fait partie d'aucun mix : c'est un réglage d'écoute, pas un effet du son voulu.
  return { ...values, preservePitch: false, meters: false, engine: false, mono: false, balance: RANGES.balance.neutral, normalize: DEFAULT_NORMALIZE, enhance: 0, bandCount: DEFAULT_BAND_COUNT, gains: Object.fromEntries(BAND_COUNTS.map((count) => [count, zeros(count)])) };
}

function clamp(value, range) {
  return Number.isFinite(value) ? Math.min(range.max, Math.max(range.min, value)) : range.neutral;
}

function sanitize(raw) {
  const clean = neutralState();
  if (!raw || typeof raw !== 'object') return clean;
  for (const key of NUMERIC_KEYS) {
    if (key in raw) clean[key] = clamp(Number(raw[key]), RANGES[key]);
  }
  // Avant la version 2, la hauteur était gardée par défaut : ce choix d'origine n'est pas repris.
  if (Number(raw.version) >= 2 && typeof raw.preservePitch === 'boolean') clean.preservePitch = raw.preservePitch;
  if (typeof raw.meters === 'boolean') clean.meters = raw.meters;
  // Le moteur audio reste coupé tant qu'on ne l'a pas demandé explicitement : aucune capture au repos.
  if (typeof raw.engine === 'boolean') clean.engine = raw.engine;
  if (typeof raw.mono === 'boolean') clean.mono = raw.mono;
  if ('balance' in raw) clean.balance = clamp(Number(raw.balance), RANGES.balance);
  if (NORMALIZE_LEVELS.some((level) => level.id === raw.normalize)) clean.normalize = raw.normalize;
  if ('enhance' in raw) clean.enhance = clamp(Number(raw.enhance), { min: 0, max: 1, neutral: 0 });
  if (BAND_COUNTS.includes(raw.bandCount)) clean.bandCount = raw.bandCount;
  for (const count of BAND_COUNTS) {
    const stored = raw.gains?.[count];
    if (Array.isArray(stored) && stored.length === count) clean.gains[count] = stored.map((gain) => clamp(Number(gain), RANGES.gain));
  }
  return clean;
}

function load() {
  try {
    return sanitize(JSON.parse(localStorage.getItem(STORAGE_KEY)));
  } catch (error) {
    log(`effets : réglages enregistrés illisibles (${error.message})`);
    return neutralState();
  }
}

function bands() {
  const gains = state.gains[state.bandCount];
  return BAND_LAYOUTS[state.bandCount].map((frequency, index) => ({ frequency, gain: gains[index] }));
}

// WebKit ne donne aucun échantillon du lecteur à la page : le cadre ne reçoit que la vitesse,
// le son est traité par le moteur natif.
// Sans garder la hauteur, le moteur natif peut rendre la vitesse lui-même, sans les coupures de WebKit.
function nativeSpeedWanted() {
  return IS_MAC && state.engine && !state.preservePitch;
}

function nativeSpeed() {
  return nativeSpeedWanted() && status.audio === 'ok';
}

function playerRate() {
  return nativeSpeed() ? sourceRate : state.rate;
}

function followSource() {
  if (!nativeSpeed()) {
    clearTimeout(sourceTimer);
    sourceTimer = null;
    sourceAskedAt = null;
    sourceRate = state.rate;
    return;
  }
  clearTimeout(sourceTimer);
  sourceTimer = null;
  if (sourceRate === state.rate) {
    sourceAskedAt = null;
    return;
  }
  const now = performance.now();
  sourceAskedAt ??= now;
  const wait = Math.max(0, Math.min(SOURCE_SETTLE_MS, sourceAskedAt + SOURCE_MAX_WAIT_MS - now));
  sourceTimer = setTimeout(() => {
    sourceTimer = null;
    sourceAskedAt = null;
    if (sourceRate === state.rate) return;
    sourceRate = state.rate;
    broadcast();
    pushNative();
  }, wait);
}

function broadcast() {
  const message = { type: COMMAND, rate: playerRate() * transitionRate, preservePitch: transitionRate === 1 ? state.preservePitch : false, remote: vinylSpins() };
  // Cible « * » : le cadre qui porte le lecteur n'est pas connu d'avance et le message ne contient que des réglages.
  for (const frame of document.querySelectorAll('iframe')) frame.contentWindow?.postMessage(message, '*');
}

function commit() {
  notify();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, version: STATE_VERSION })), SAVE_DELAY_MS);
  followSource();
  broadcast();
  pushNative();
}

function nativeRequest() {
  const request = { enabled: state.engine && (usesAudioProcessing() || nativeSpeedWanted() || state.meters || mixEngine || musicHaptics.on || pulseListeners.size > 0), playing, bands: bands(), meters: (state.meters || pulseListeners.size > 0) && !document.hidden, tempo: mixEngine, haptics: musicHaptics.on, hapticsFull: musicHaptics.full, hapticsDelay: musicHaptics.delay, hapticsPower: musicHaptics.power };
  for (const key of NATIVE_KEYS) request[key] = state[key];
  request.vinylSpeed = state.rate * transitionRate;
  request.speedOn = nativeSpeed();
  request.speed = state.rate;
  request.speedSource = playerRate();
  request.vinylVolume = vinylVolume;
  request.reverb = state.reverb * REVERB_SCALE;
  request.normalize = normalizeStrength();
  request.enhance = comparing ? 0 : state.enhance;
  request.mono = state.mono;
  request.balance = state.balance;
  return request;
}

// Un potard qu'on tourne déclenche des dizaines de changements : le moteur n'en reçoit qu'un par intervalle.
function pushNative() {
  if (nativeTimer !== null) return;
  nativeTimer = setTimeout(() => {
    nativeTimer = null;
    send('fx', nativeRequest());
  }, NATIVE_DELAY_MS);
}

function assign(values) {
  for (const key of NUMERIC_KEYS) {
    if (key in values) state[key] = clamp(Number(values[key]), RANGES[key]);
  }
  if (typeof values.preservePitch === 'boolean') state.preservePitch = values.preservePitch;
  if (typeof values.meters === 'boolean') state.meters = values.meters;
  if (typeof values.engine === 'boolean') state.engine = values.engine;
  // Mono et balance ne font partie d'aucun mix : ils dépendent de l'écoute, pas du son voulu.
  if (typeof values.mono === 'boolean') state.mono = values.mono;
  if ('balance' in values) state.balance = clamp(Number(values.balance), RANGES.balance);
}

function curveGain(curve, frequency) {
  if (curve.length === 0) return 0;
  if (frequency <= curve[0][0]) return curve[0][1];
  for (let index = 1; index < curve.length; index += 1) {
    const [lowFrequency, lowGain] = curve[index - 1];
    const [highFrequency, highGain] = curve[index];
    if (frequency > highFrequency) continue;
    const ratio = Math.log2(frequency / lowFrequency) / Math.log2(highFrequency / lowFrequency);
    return lowGain + (highGain - lowGain) * ratio;
  }
  return curve[curve.length - 1][1];
}

// Courbe des bandes actuelles : elle se rejoue sur n'importe quel nombre de bandes.
function currentCurve() {
  const gains = state.gains[state.bandCount];
  if (gains.every((gain) => gain === 0)) return [];
  return BAND_LAYOUTS[state.bandCount].map((frequency, index) => [frequency, gains[index]]);
}

function cleanCurve(raw) {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((point) => Array.isArray(point) && Number.isFinite(Number(point[0])) && Number.isFinite(Number(point[1])))
    .map(([frequency, gain]) => [Math.min(20000, Math.max(20, Number(frequency))), clamp(Number(gain), RANGES.gain)])
    .sort((first, second) => first[0] - second[0])
    .slice(0, 32);
}

function setCurve(curve) {
  state.gains[state.bandCount] = BAND_LAYOUTS[state.bandCount].map((frequency) => clamp(Math.round(curveGain(curve, frequency) / GAIN_STEP) * GAIN_STEP, RANGES.gain));
}

// Les craquements s'ajoutent après le volume du lecteur : ils doivent baisser avec lui.
export function setVinylVolume(gain) {
  const clean = Number.isFinite(gain) ? Math.min(1, Math.max(0, gain)) : 1;
  if (Math.abs(clean - vinylVolume) < 0.01) return;
  vinylVolume = clean;
  if (state.vinyl > 0) pushNative();
}

// Freinage et démarrage de platine : seulement quand le moteur remplace vraiment le son de l'app (macOS).
export function vinylSpins() {
  return IS_MAC && state.vinyl > 0 && usesAudioProcessing() && status.audio === 'ok';
}

// Le freinage rend la main quand il est fini, compté côté natif : en arrière-plan, les minuteries de la page traînent.
export function spinVinyl(up, seconds) {
  if (up) {
    send('fx_spin', { up, seconds });
    return Promise.resolve();
  }
  return request('fx_spin', { up, seconds });
}

export function setTransitionRate(factor) {
  const clean = Number.isFinite(factor) ? Math.min(TRANSITION_RATE_LIMITS[1], Math.max(TRANSITION_RATE_LIMITS[0], factor)) : 1;
  if (clean === transitionRate) return;
  transitionRate = clean;
  broadcast();
}

// Le Mix superpose les deux titres dans le moteur natif : il doit tourner même sans effet réglé.
export function setMixEngine(enabled) {
  if (enabled === mixEngine) return;
  mixEngine = enabled;
  pushNative();
}

// Sur Mac, une capture active remplace le son de l'app : le volume d'écoute peut alors être appliqué par le moteur.
export function engineCarriesSound() {
  return IS_MAC && status.audio === 'ok';
}

export function engineReady() {
  return mixEngine && transitionsSupported && status.audio === 'ok';
}

export function triggerTransition(step) {
  send('fx_transition', step);
}

// Avance de lecture possible pour un enchaînement, ou null : garder la hauteur à une autre vitesse que 1 ne se compense pas.
export function aheadFactor() {
  if (state.preservePitch && state.rate !== 1) return null;
  return state.rate * AHEAD_FACTOR <= FRAME_RATE_MAX ? AHEAD_FACTOR : null;
}

// Prévient dès que le lecteur a réellement pris la vitesse demandée par le Mix.
export function onTransitionRate(listener) {
  rateListeners.add(listener);
}

export function onRateShift(listener) {
  rateShiftListeners.add(listener);
}

export function onTempo(listener) {
  tempoListeners.add(listener);
}

export function getSettings() {
  const values = Object.fromEntries(NUMERIC_KEYS.map((key) => [key, state[key]]));
  return { ...values, preservePitch: state.preservePitch, meters: state.meters, engine: state.engine, mono: state.mono, balance: state.balance, bandCount: state.bandCount, frequencies: BAND_LAYOUTS[state.bandCount].slice(), gains: state.gains[state.bandCount].slice() };
}

function getStatus() {
  return { ...status };
}

export function subscribe(listener) {
  listeners.add(listener);
  listener(getSettings(), getStatus());
  return () => listeners.delete(listener);
}

export function update(values) {
  assign(values);
  commit();
}

export function setBandGain(index, gain) {
  const gains = state.gains[state.bandCount];
  if (!Number.isInteger(index) || index < 0 || index >= gains.length) return;
  gains[index] = clamp(Number(gain), RANGES.gain);
  commit();
}

export function setBandCount(count) {
  if (!BAND_COUNTS.includes(count)) return;
  state.bandCount = count;
  commit();
}

function loadEqPresets() {
  try {
    const raw = JSON.parse(localStorage.getItem(EQ_PRESETS_KEY));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((preset) => preset && typeof preset.id === 'string' && typeof preset.name === 'string')
      .slice(0, EQ_PRESET_LIMIT)
      .map((preset) => ({ id: preset.id, name: preset.name.slice(0, MIX_NAME_LIMIT), curve: cleanCurve(preset.curve) ?? [] }));
  } catch (error) {
    log(`égaliseur : courbes enregistrées illisibles (${error.message})`);
    return [];
  }
}

const eqPresets = loadEqPresets();

function storeEqPresets() {
  localStorage.setItem(EQ_PRESETS_KEY, JSON.stringify(eqPresets));
  notify();
}

export const listEqPresets = () => eqPresets.map((preset) => ({ id: preset.id, name: preset.name }));
export const eqPresetCurve = (id) => (EQ_PRESETS.find((entry) => entry.id === id) ?? eqPresets.find((entry) => entry.id === id))?.curve ?? null;
export const canSaveEqPreset = () => eqPresets.length < EQ_PRESET_LIMIT;

export function saveEqPreset(name) {
  const clean = String(name ?? '').trim().slice(0, MIX_NAME_LIMIT);
  if (!clean || !canSaveEqPreset()) return null;
  const preset = { id: crypto.randomUUID(), name: clean, curve: currentCurve() };
  eqPresets.push(preset);
  storeEqPresets();
  return preset.id;
}

export function removeEqPreset(id) {
  const index = eqPresets.findIndex((entry) => entry.id === id);
  if (index < 0) return;
  eqPresets.splice(index, 1);
  storeEqPresets();
}

export function applyEqPreset(id) {
  const preset = EQ_PRESETS.find((entry) => entry.id === id) ?? eqPresets.find((entry) => entry.id === id);
  if (!preset) return;
  setCurve(preset.curve);
  commit();
}

export function applyPreset(id) {
  const preset = PRESETS.find((entry) => entry.id === id);
  if (!preset) return;
  assign({ ...neutralEffects(), ...preset.values });
  setCurve(preset.eq ?? []);
  commit();
}

function effectValues(source) {
  const values = {};
  for (const key of NUMERIC_KEYS) {
    const value = clamp(Number(source?.[key] ?? RANGES[key].neutral), RANGES[key]);
    if (value !== RANGES[key].neutral) values[key] = value;
  }
  if (source?.preservePitch === true) values.preservePitch = true;
  return values;
}

function loadMixes() {
  try {
    const raw = JSON.parse(localStorage.getItem(MIXES_KEY));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((mix) => mix && typeof mix.id === 'string' && typeof mix.name === 'string')
      .slice(0, MIX_LIMIT)
      .map((mix) => ({ id: mix.id, name: mix.name.slice(0, MIX_NAME_LIMIT), values: effectValues(mix.values), eq: cleanCurve(mix.eq) ?? undefined }));
  } catch (error) {
    log(`mix : liste enregistrée illisible (${error.message})`);
    return [];
  }
}

const mixes = loadMixes();

function storeMixes() {
  localStorage.setItem(MIXES_KEY, JSON.stringify(mixes));
  notify();
}

export const listMixes = () => mixes.map((mix) => ({ ...mix, values: { ...mix.values }, eq: mix.eq?.map((point) => [...point]) }));
export const canSaveMix = () => mixes.length < MIX_LIMIT;

// Enregistre tout le son en cours sous un nom : les effets et la courbe de l'égaliseur.
export function saveMix(name) {
  const clean = String(name ?? '').trim().slice(0, MIX_NAME_LIMIT);
  if (!clean || !canSaveMix()) return null;
  const mix = { id: crypto.randomUUID(), name: clean, values: effectValues(state), eq: currentCurve() };
  mixes.push(mix);
  storeMixes();
  return mix.id;
}

export function overwriteMix(id) {
  const mix = mixes.find((entry) => entry.id === id);
  if (!mix) return;
  mix.values = effectValues(state);
  mix.eq = currentCurve();
  storeMixes();
}

export function removeMix(id) {
  const index = mixes.findIndex((entry) => entry.id === id);
  if (index < 0) return;
  mixes.splice(index, 1);
  storeMixes();
}

export function applyMix(id) {
  const mix = mixes.find((entry) => entry.id === id);
  if (!mix) return;
  assign({ ...neutralEffects(), ...mix.values });
  // Un mix enregistré avant l'égaliseur garde celui en cours.
  if (mix.eq) setCurve(mix.eq);
  commit();
}

function neutralEffects() {
  return { ...Object.fromEntries(NUMERIC_KEYS.map((key) => [key, RANGES[key].neutral])), preservePitch: false };
}

export function reset() {
  assign(neutralEffects());
  for (const count of BAND_COUNTS) state.gains[count] = zeros(count);
  commit();
}

const between = (min, max) => min + Math.random() * (max - min);
const chance = (probability) => Math.random() < probability;
const pick = (items) => items[Math.floor(Math.random() * items.length)];
const round = (value, step) => Math.round(value / step) * step;

// Tire un mélange d'effets cohérent : une allure (ralenti, accéléré ou normal), puis un habillage.
export function generateMix() {
  const values = neutralEffects();
  const pace = pick(['slow', 'fast', 'steady']);
  if (pace === 'slow') values.rate = round(between(0.78, 0.92), 0.01);
  if (pace === 'fast') values.rate = round(between(1.1, 1.3), 0.01);
  values.preservePitch = pace === 'steady' || chance(0.3);
  if (chance(pace === 'slow' ? 0.9 : 0.5)) {
    values.reverb = round(between(0.15, 0.5), 0.01);
    values.reverbSize = round(between(1.5, 5), 0.1);
  }
  if (chance(0.6)) values.bass = round(between(3, 10), 0.5);
  if (chance(0.25)) {
    values.echo = round(between(0.1, 0.3), 0.01);
    values.echoTime = round(between(0.15, 0.45), 0.01);
  }
  if (chance(0.2)) {
    values.pan8d = round(between(0.5, 0.95), 0.01);
    values.pan8dPeriod = round(between(6, 14), 0.5);
  }
  if (pace === 'slow' && chance(0.5)) values.lowpass = round(between(0.1, 0.35), 0.01);
  assign(values);
  setCurve(pick(EQ_PRESETS).curve);
  commit();
  return describe();
}

const decimal = (value, digits) => value.toFixed(digits).replace('.', ',');
const percent = (value) => `${Math.round(value * 100)} %`;

export function describe() {
  const parts = [];
  if (state.rate !== RANGES.rate.neutral) parts.push(`${decimal(state.rate, 2)}×${state.preservePitch ? '' : ' avec la hauteur'}`);
  if (state.bass > 0) parts.push(`graves +${decimal(state.bass, 1)} dB`);
  if (state.reverb > 0) parts.push(`réverb ${percent(state.reverb)}`);
  if (state.echo > 0) parts.push(`écho ${percent(state.echo)}`);
  if (state.pan8d > 0) parts.push(`8D ${percent(state.pan8d)}`);
  if (state.lowpass > 0) parts.push(`filtre ${percent(state.lowpass)}`);
  if (state.punch > 0) parts.push(`punch ${percent(state.punch)}`);
  if (state.width !== 0) parts.push(state.width < 0 ? `stéréo resserrée ${percent(-state.width)}` : `stéréo élargie ${percent(state.width)}`);
  if (state.karaoke > 0) parts.push(`karaoké ${percent(state.karaoke)}`);
  if (state.lofi > 0) parts.push(`lo-fi ${percent(state.lofi)}`);
  if (state.vinyl > 0) parts.push(`vinyle ${percent(state.vinyl)}`);
  if (state.gains[state.bandCount].some((gain) => gain !== 0)) parts.push(`égaliseur ${state.bandCount} bandes`);
  // Espaces insécables dans chaque effet : la ligne se coupe entre deux effets, jamais entre un nom et sa valeur.
  return parts.length ? parts.map((part) => part.replace(/\s/g, '\u00a0')).join('\u00a0· ') : 'Aucun effet';
}

const normalizeStrength = () => NORMALIZE_LEVELS.find((level) => level.id === state.normalize)?.strength ?? 0;

export const getNormalize = () => state.normalize;

export function setNormalize(id) {
  if (!NORMALIZE_LEVELS.some((level) => level.id === id)) return;
  state.normalize = id;
  commit();
}

// Qualité du son : embellissement du son capté (aigus rouverts par une étagère d'air, bas-médium dégagé, exciter
// d'harmoniques). Ce n'est pas du lossless : l'information jetée à l'encodage ne revient pas. Chaque niveau fixe
// la force « enhance » envoyée au moteur.
export const QUALITY_LEVELS = [
  { id: 'normal', label: 'Normale', enhance: 0 },
  { id: 'enhanced', label: 'Améliorée', enhance: 0.5 },
  { id: 'max', label: 'Maximale', enhance: 1 },
];

export const getQuality = () =>
  QUALITY_LEVELS.reduce((best, level) =>
    Math.abs(level.enhance - state.enhance) < Math.abs(best.enhance - state.enhance) ? level : best,
  ).id;

export function setQuality(id) {
  const level = QUALITY_LEVELS.find((entry) => entry.id === id);
  if (!level) return;
  state.enhance = level.enhance;
  commit();
}

// Le temps d'un appui, le moteur reçoit le son sans la qualité ; le réglage, lui, ne bouge pas.
export function compareOriginal(on) {
  if (comparing === on) return;
  comparing = on;
  pushNative();
}

// Courbe de l'égaliseur en cours, pour la mémoriser ailleurs (par sortie audio), et son rappel.
export const currentEqCurve = () => currentCurve();

export function setEqCurve(curve) {
  const clean = cleanCurve(curve) ?? [];
  if (JSON.stringify(clean) === JSON.stringify(currentCurve())) return;
  setCurve(clean);
  commit();
}

// Un effet de plugin actif a besoin du moteur, même si aucun réglage intégré ne bouge.
export function setPluginEffects(active) {
  if (active === pluginEffects) return;
  pluginEffects = active;
  pushNative();
}

function usesAudioProcessing() {
  if (!state.engine) return false;
  if (pluginEffects) return true;
  if (normalizeStrength() > 0 || state.enhance > 0 || state.mono || state.balance !== 0) return true;
  return AUDIO_KEYS.some((key) => state[key] !== RANGES[key].neutral) || state.gains[state.bandCount].some((gain) => gain !== 0);
}

// Vitesse réellement appliquée par le lecteur, pour extrapoler la position affichée.
export function effectiveRate() {
  return status.linked && status.rate ? status.rate : 1;
}

export function setPlaying(value) {
  if (value === playing) return;
  playing = value;
  pushNative();
}

// Après un refus, le moteur n'insiste plus tant qu'il n'a pas été coupé puis redemandé.
export function retryAudio() {
  if (IS_MAC) {
    send('fx_ask_access');
    return;
  }
  send('fx', { ...nativeRequest(), enabled: false });
  pushNative();
}

// Le son haptique fait battre le trackpad sur les temps forts : le moteur doit tourner pour les entendre.
export function setMusicHaptics(next) {
  musicHaptics = next;
  pushNative();
}

// Tant qu'un abonné existe, le moteur mesure le niveau ; se désabonner le remet au repos.
export function watchPulse(listener) {
  pulseListeners.add(listener);
  pushNative();
  return () => {
    pulseListeners.delete(listener);
    pushNative();
  };
}

export function onLevels(listener) {
  levelListeners.add(listener);
}

function notify() {
  for (const listener of listeners) listener(getSettings(), getStatus());
}

on('fx_state', (payload) => {
  const next = NATIVE_STATES[payload?.state] ?? NATIVE_STATES.failed;
  if (next.audio === status.audio && next.reason === status.reason) return;
  Object.assign(status, next);
  followSource();
  notify();
  broadcast();
  pushNative();
});

const karaoke = { state: 'missing', progress: 0, latency: 0 };
const karaokeListeners = new Set();
const KARAOKE_STATES = new Set(['missing', 'downloading', 'download_failed', 'off', 'loading', 'ready', 'failed']);

export function getKaraoke() {
  return { ...karaoke };
}

export function onKaraoke(listener) {
  karaokeListeners.add(listener);
  return () => karaokeListeners.delete(listener);
}

function takeKaraoke(payload) {
  if (!KARAOKE_STATES.has(payload?.state)) return;
  karaoke.state = payload.state;
  karaoke.progress = Number.isFinite(payload.progress) ? Math.min(100, Math.max(0, payload.progress)) : 0;
  karaoke.latency = Number.isFinite(payload.latency) ? Math.max(0, payload.latency) : 0;
  for (const listener of karaokeListeners) listener(getKaraoke());
}

export function downloadKaraoke() {
  send('karaoke_download');
}

on('fx_karaoke', takeKaraoke);
request('karaoke_model').then(takeKaraoke);

// Fenêtre cachée : le moteur cesse d'envoyer les niveaux des jauges.
document.addEventListener('visibilitychange', pushNative);

on('fx_tempo', (tempo) => {
  transitionsSupported = true;
  if (!Number.isFinite(tempo?.bpm) || !Number.isFinite(tempo?.confidence)) return;
  for (const listener of tempoListeners) listener(tempo);
});

on('fx_levels', (levels) => {
  if (!Array.isArray(levels) || levels.length !== METER_BANDS || !levels.every(Number.isFinite)) return;
  if (state.meters) for (const listener of levelListeners) listener(levels);
  for (const listener of pulseListeners) listener(levels);
});

window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object' || data.type !== STATUS) return;
  if (data.configured === false) {
    broadcast();
    return;
  }
  const next = {
    linked: Number(data.elements) > 0,
    rate: Number.isFinite(data.rate) ? data.rate : null,
  };
  if (next.linked === status.linked && next.rate === status.rate) return;
  // Avant de changer de vitesse : chacun fige ce qu'il a extrapolé avec l'ancienne.
  for (const listener of rateShiftListeners) listener();
  Object.assign(status, next);
  if (next.rate !== null && Math.abs(next.rate - playerRate() * transitionRate) < RATE_TOLERANCE) {
    for (const listener of rateListeners) listener(transitionRate);
  }
  log(`effets : cadre ${event.origin}, lecteur ${next.linked ? 'relié' : 'absent'}, vitesse ${next.rate ?? '?'}`);
  notify();
});

pushNative();
