import { request, log, send, on } from './bridge.js';
import { get, put, post } from './api.js';
import { recordListening } from './history.js';
import { knownPlaylist } from './library.js';
import { deviceName } from './device-name.js';
import { effectiveRate, engineCarriesSound, subscribe as watchFx, setVinylVolume, vinylSpins, spinVinyl, setTransitionRate, setMixEngine, engineReady, triggerTransition, onTempo, aheadFactor, onTransitionRate, onRateShift } from './fx.js';

const SDK_URL = 'https://sdk.scdn.co/spotify-player.js';
const INITIAL_VOLUME = 0.7;
const VOLUME_STORAGE_KEY = 'spotirust.volume';
// Assez court pour que la commande paraisse immédiate, assez long pour entendre le disque ralentir.
const VINYL_BRAKE_SECONDS = 0.3;
const VINYL_START_SECONDS = 0.15;
// Changement de titre en mode vinyle : le disque freine, l'aiguille se lève, le suivant repart.
const RECORD_BRAKE_SECONDS = 0.2;
const RECORD_START_SECONDS = 0.15;
const RECORD_WAIT_MS = 3500;
// Titre relancé alors qu'il venait de commencer : rien ne distingue son redémarrage, on n'attend pas plus.
const RECORD_RESTART_MS = 1000;
const RECORD_RESTART_WAIT_MS = 600;
const PREVIOUS_RESTART_MS = 20_000;
// Deux appuis rapprochés sur la touche média : macOS répète l'ancienne action tant que le lecteur n'a pas suivi.
const REMOTE_REPEAT_MS = [200, 1500];
let spinTurn = 0;
const TICK_INTERVAL_MS = 500;
const VOLUME_CURVE = 3;
const REPEAT_MODES = ['off', 'context', 'track'];
const MODE_HOLD_MS = 4000;
const held = { repeat: null };
// L'aléatoire est retenu par source (playlist, likés, album…) : Spotify le remet à zéro à chaque liste lancée par l'app.
const SHUFFLE_STORAGE_KEY = 'spotirust.shuffle-sources';
const SHUFFLE_SOURCES_MAX = 500;
const LOOSE_SOURCE = 'loose';
const LIKED_KEY = 'spotify:collection';
const MIX_STORAGE_KEY = 'spotirust.mix';
const MIX_ON = '1';
const MIX_OFF = '0';
const MIX_TICK_MS = 100;
// Un fondu d'une seconde a besoin de pas plus fins pour rester fluide.
const CROSSFADE_TICK_MS = 30;
// Enchaînement façon DJ : la fin du titre est coupée, le suivant démarre après son intro,
// et le tempo monte un peu avant la coupe puis revient à la normale après.
const MIX_CUT_END_MS = 6000;
const MIX_OUT_MS = 7000;
const MIX_SKIP_INTRO_MS = 3000;
const MIX_IN_MS = 7000;
const MIX_FLOOR = 0.2;
const MIX_RATE_PEAK = 1.06;
// Chaque changement de vitesse coûte une micro-coupure au lecteur : le tempo bouge par paliers, pas en continu.
const MIX_RATE_STEP = 0.02;
const MIX_MIN_TRACK_MS = 30000;
const MIX_GAIN_STEP = 0.004;
// Au-delà de cet écart de tempo, caler le titre entrant s'entendrait : on casse le rythme (arrêt de platine, roulement) au lieu de le fondre.
const MIX_SYNC_MAX = 0.08;
// Durée du fondu : la fin du titre sortant mise en réserve, tirée au hasard pour chaque titre.
const MIX_RESERVE_MS = [6000, 8000, 10000];
const MIX_FADE_KEY = 'spotirust.mix.fade';
// Fondu enchaîné classique : rien que le volume, sur la toute fin du titre. Jamais le moteur audio, donc ni vitesse ni tonalité touchées.
// Le Mix le remplace tant qu'il est actif.
const CROSSFADE_KEY = 'spotirust.crossfade';
const CROSSFADE_LENGTH_KEY = 'spotirust.crossfade.length';
// L'ancien interrupteur « Fondu enchaîné » des réglages allumait en fait le Mix : qui l'avait activé voulait un fondu, pas le Mix.
const CROSSFADE_MIGRATED_KEY = 'spotirust.crossfade.migrated';
if (localStorage.getItem(CROSSFADE_MIGRATED_KEY) === null) {
  localStorage.setItem(CROSSFADE_MIGRATED_KEY, MIX_ON);
  if (localStorage.getItem(MIX_STORAGE_KEY) === MIX_ON) {
    localStorage.setItem(CROSSFADE_KEY, MIX_ON);
    localStorage.setItem(MIX_STORAGE_KEY, MIX_OFF);
  }
}
export const CROSSFADE_LENGTHS = [['1', '1 s'], ['1.5', '1,5 s'], ['2', '2 s']].map(([id, label]) => ({ id, label }));
const CROSSFADE_DEFAULT = '1.5';
// Le volume ne descend pas à zéro : la fin reste audible, le fondu ne « mange » presque rien.
const CROSSFADE_FLOOR = 0.15;
const CROSSFADE_IN_MS = 500;
const MIX_FADE_AUTO = 'auto';
export const MIX_FADES = [
  { id: MIX_FADE_AUTO, label: 'Auto' },
  ...[4, 6, 8, 10, 12].map((seconds) => ({ id: String(seconds), label: `${seconds} s` })),
];
// Toute fin du titre sortant, sacrifiée : le lecteur change de titre pendant ce temps.
const MIX_SEAL_MS = 800;
const MIX_LATE_MS = 1500;
const MIX_SEAL_GRACE_MS = 4000;
const MIX_ASK_TIMEOUT_MS = 1000;
const MIX_RETURN_MS = 8000;
const MIX_KINDS_SMOOTH = ['blend', 'rise', 'sink', 'echo'];
const MIX_KINDS_CLASH = ['brake', 'echo'];
const STAGE_ASKING = 'asking';
const STAGE_AHEAD = 'ahead';
const STAGE_SEALED = 'sealed';
const STAGE_CROSS = 'cross';
// Ancien compteur d'écoutes, retiré : sa trace est effacée.
localStorage.removeItem('spotirust.plays');
const BPM_STORAGE_KEY = 'spotirust.bpm';
const BPM_CACHE_LIMIT = 500;
const BPM_MIN_CONFIDENCE = 0.25;
const BPM_MIN_SAMPLES = 3;
const BPM_SAVE_EVERY = 5;
// Le début du titre est encore couvert par l'enchaînement : sa mesure serait celle du mélange.
const BPM_SETTLE_MS = 20000;
const RESUME_STORAGE_KEY = 'spotirust.lastPlayback';
const RESUME_SAVE_INTERVAL_MS = 5000;
const RESUME_MAX_TEXT = 300;
const RESUME_MAX_ARTISTS = 10;
const RESUME_MAX_IMAGES = 4;
const RESUME_MAX_URIS = 200;
const RESUME_SKIP_TIMEOUT_MS = 6000;
const TRACK_URI_PATTERN = /^spotify:track:[0-9A-Za-z]{22}$/;
const ARTIST_URI_PATTERN = /^spotify:artist:[0-9A-Za-z]{22}$/;
const LIKED_NAME = 'Titres likés';
const CONTEXT_URI_PATTERN = /^spotify:(?:playlist|album|artist):[0-9A-Za-z]{22}$/;
const IMAGE_URL_PATTERN = /^https:\/\/[a-z0-9.-]+\.(?:scdn\.co|spotifycdn\.com)\//;
const CONTEXT_REFUSED = [400, 403, 404];
const STATUS_NOT_FOUND = 404;
const RECONNECT_TIMEOUT_MS = 8000;
const RECONNECT_POLL_MS = 100;
const RECONNECT_FAILED = 'Le lecteur a perdu la connexion à Spotify. Réessaie dans un instant.';
const RECONNECT_ATTEMPTS = 4;
// Le lecteur du SDK pèse plus de 100 Mo : en pause depuis ce temps, il est déchargé, puis rechargé à la reprise.
const SLEEP_AFTER_MS = 30 * 60 * 1000;
const SDK_FRAME_SELECTOR = 'iframe[src^="https://sdk.scdn.co/"]';
const RECONNECT_BACKOFF_MS = 1500;
const WATCHDOG_MS = 30000;
const DEVICE_CHECK_MS = 120000;
const SLEEP_GAP_MS = 60000;
const PAUSE_RETRY_MS = 500;
const PAUSE_ATTEMPTS = 8;
const BACK_WINDOW_MS = 6000;
const PEEK_STEP_MS = 3000;
const PEEK_QUEUE_RETRIES = 8;
const PEEK_QUEUE_RETRY_MS = 300;
const PEEK_BUSY = 'busy';
const PEEK_REMOTE = 'remote';
const REMOTE_POLL_MS = 4000;
// Sans autre appareil en lecture, l'état distant est relu de moins en moins souvent : une app en pause des heures
// ne doit pas user le quota de Spotify toutes les 4 s.
const REMOTE_QUIET_POLL_MS = 15000;
const REMOTE_IDLE_POLL_MS = 60000;
const REMOTE_QUIET_AFTER_MS = 2 * 60 * 1000;
const REMOTE_AFTER_LOSS_MS = 1200;
const REMOTE_SETTLE_MS = 700;
const REMOTE_HOLD_MS = 6000;
const REMOTE_VOLUME_DELAY_MS = 250;
const REMOTE_FRESH_MS = 3000;
const REMOTE_CHECK_MS = 1200;
const REMOTE_UNKNOWN = 'un autre appareil';
const ERROR_EVENTS = ['initialization_error', 'authentication_error', 'account_error', 'playback_error'];

const resume = readResume();
// Liste lancée sans playlist derrière (titres likés, radio, file maison) : gardée pour reprendre au même endroit.
let playedUris = resume?.uris ?? null;
// Ce que représente une liste jouée sans contexte Spotify (les titres likés lus par l'app) : affiché comme un contexte.
let playedSource = resume?.source ?? null;
const state = {
  // « pending » : le titre affiché vient de la session précédente et n'est pas encore chargé dans le lecteur.
  pending: Boolean(resume),
  ready: false,
  // Lecture demandée, son pas encore sorti : le bouton le montre et un second clic ne relance rien.
  starting: false,
  deviceId: null,
  paused: true,
  position: resume?.position ?? 0,
  duration: resume?.duration ?? 0,
  track: resume?.track ?? null,
  context: resume?.context ?? (resume?.source && resume.uris ? { ...resume.source, virtual: true } : null),
  shuffle: false,
  nextTrack: null,
  repeat: 'off',
  volume: readStoredVolume(),
  mix: localStorage.getItem(MIX_STORAGE_KEY) === MIX_ON,
  crossfade: localStorage.getItem(CROSSFADE_KEY) === MIX_ON,
  error: null,
  // Lecture en cours sur un autre appareil du compte : { id, name }. L'état affiché est alors le sien.
  remote: null,
  // Titre lu par Crossfade, faute de Spotify.
  backup: false,
};
// Enchaînements du Mix : « fade » multiplie le volume réglé sans jamais y toucher, ni l'enregistrer.
let mixFade = MIX_FADES.some((fade) => fade.id === localStorage.getItem(MIX_FADE_KEY)) ? localStorage.getItem(MIX_FADE_KEY) : MIX_FADE_AUTO;
let crossfadeLength = CROSSFADE_LENGTHS.some((length) => length.id === localStorage.getItem(CROSSFADE_LENGTH_KEY)) ? localStorage.getItem(CROSSFADE_LENGTH_KEY) : CROSSFADE_DEFAULT;
// « mix », « fade » (fondu classique) ou null : le Mix prend le pas sur le fondu sans toucher à son réglage.
const transitionMode = () => (state.mix ? 'mix' : state.crossfade ? 'fade' : null);
const crossfadeMs = () => Number(crossfadeLength) * 1000;
const reserveFor = () => (mixFade === MIX_FADE_AUTO ? pick(MIX_RESERVE_MS, null) : Number(mixFade) * 1000);
const mix = { timer: null, fade: 1, muted: false, sentGain: null, trackUri: null, fadeInUri: null, blockedUri: null, skipRequested: false, cutUri: null, nextUri: null, plan: null, lastKind: null, stage: null, stageUri: null, factor: 1, askedAt: 0, sealedAt: 0, aheadFrom: 0, crossAt: null, reserveMs: MIX_RESERVE_MS[1] };
// Lecture éclair : pendant qu'elle dure, l'état affiché est gelé ; « ghostUri » écarte ensuite le titre qu'elle a laissé en pause dans le lecteur.
const peek = { active: false, overridden: false, ghostUri: null };
const excerpts = { turn: 0, level: 1, active: false };
const warm = { active: false, wanted: false, done: null };
// Lectures demandées par l'utilisateur, par opposition au préchauffage qui doit toujours leur céder la place.
let playTurn = 0;
let playsRunning = 0;
const stateWaiters = new Set();
let lastSdk = null;
let lastSdkAt = 0;
const listeners = new Set();
const tickListeners = new Set();
let sdkPlayer = null;
let lastSync = 0;
let needsActivation = false;
let sleeping = false;
// Commandes en cours : le lecteur n'est jamais déchargé sous leurs pieds.
let commandsRunning = 0;
const WAKE_TIMEOUT_MS = 10000;
const WAKE_ATTEMPTS = 3;
let waking = null;
let pausedSince = null;
let lastResumeSave = 0;

function readStoredVolume() {
  const stored = Number.parseFloat(localStorage.getItem(VOLUME_STORAGE_KEY));
  return Number.isFinite(stored) && stored >= 0 && stored <= 1 ? stored : INITIAL_VOLUME;
}

function isText(value) {
  return typeof value === 'string' && value.length <= RESUME_MAX_TEXT;
}

function cleanDuration(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function cleanArtists(artists) {
  if (!Array.isArray(artists)) return [];
  return artists
    .filter((artist) => isText(artist?.name))
    .slice(0, RESUME_MAX_ARTISTS)
    .map((artist) => ({ name: artist.name, uri: ARTIST_URI_PATTERN.test(artist.uri ?? '') ? artist.uri : null }));
}

function cleanImages(images) {
  if (!Array.isArray(images)) return [];
  return images
    .filter((image) => typeof image?.url === 'string' && IMAGE_URL_PATTERN.test(image.url))
    .slice(0, RESUME_MAX_IMAGES)
    .map((image) => ({ url: image.url, width: cleanDuration(image.width), height: cleanDuration(image.height) }));
}

function cleanUris(uris) {
  return Array.isArray(uris) ? uris.filter((uri) => TRACK_URI_PATTERN.test(uri ?? '')).slice(0, RESUME_MAX_URIS) : null;
}

// Dernier titre de la session précédente : tout ce qui sort du stockage est revalidé avant d'être affiché.
function readResume() {
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(RESUME_STORAGE_KEY) ?? 'null');
  } catch {
    log('reprise : mémoire illisible');
    return null;
  }
  const duration = cleanDuration(stored?.duration);
  if (!TRACK_URI_PATTERN.test(stored?.uri ?? '') || !isText(stored.name) || !duration) return null;
  return {
    position: Math.min(cleanDuration(stored.position) ?? 0, duration),
    duration,
    track: { uri: stored.uri, linkedUri: null, name: stored.name, artists: cleanArtists(stored.artists), album: { name: isText(stored.album) ? stored.album : '', images: cleanImages(stored.images) } },
    context: CONTEXT_URI_PATTERN.test(stored.contextUri ?? '') ? { uri: stored.contextUri, name: null } : null,
    uris: cleanUris(stored.uris),
    source: isText(stored.source?.uri) && isText(stored.source?.name) ? { uri: stored.source.uri, name: stored.source.name } : null,
  };
}

const listHolds = (track) => Boolean(playedUris?.some((uri) => uri === track?.uri || uri === track?.linkedUri));

function saveResume() {
  if (excerpts.active || !state.track || !TRACK_URI_PATTERN.test(state.track.uri ?? '')) return;
  lastResumeSave = performance.now();
  const snapshot = {
    uri: state.track.uri,
    name: state.track.name,
    artists: cleanArtists(state.track.artists),
    album: state.track.album?.name ?? '',
    images: cleanImages(state.track.album?.images),
    duration: state.duration,
    position: Math.round(currentPosition()),
    contextUri: CONTEXT_URI_PATTERN.test(state.context?.uri ?? '') ? state.context.uri : null,
    uris: listHolds(state.track) ? playedUris : null,
    source: listHolds(state.track) && playedSource ? { uri: playedSource.uri, name: playedSource.name } : null,
  };
  try {
    localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(snapshot));
  } catch (error) {
    log(`reprise : non enregistrée (${error.name})`);
  }
}

// L'oreille perçoit le volume de façon logarithmique : le curseur suit une courbe cubique,
// sinon presque toute la course utile se joue dans le premier quart.
const toGain = (position) => position ** VOLUME_CURVE;

// Les écarts infimes ne sont pas envoyés au lecteur, sauf aux deux bouts de la rampe, qui doivent être exacts.
// Pendant la capture, l'app joue à −40 dB et le moteur remonte le son : le partage d'écran, qui entend l'app
// avant la coupure du moteur, ne reçoit plus qu'une version. Baisser d'abord, compenser ensuite : jamais l'inverse.
const SOURCE_SETTLE_MS = 300;
const SOURCE_TRIPS_MAX = 3;
// `bypass` : la lecture de secours sort à plein volume, il n'y a rien à compenser.
const source = { offered: 1, gain: 1, turn: 0, trips: 0, bypass: false };

// Le son passé par le moteur arrive avec son retard (karaoké compris) : le volume d'écoute est alors appliqué
// à la sortie du moteur, qui répond tout de suite ; le lecteur ne garde que les fondus et les coupures.
let engineVolume = null;
function playerShare(gain) {
  const listening = toGain(state.volume);
  const carried = engineCarriesSound();
  const wanted = carried ? listening : 1;
  if (wanted !== engineVolume) {
    engineVolume = wanted;
    send('fx_volume', { volume: wanted });
  }
  if (!carried) return gain;
  return listening > 0 ? Math.min(1, gain / listening) : 1;
}

const sdkVolume = (gain) => {
  const share = playerShare(gain);
  setVinylVolume(share);
  return sdkPlayer.setVolume(share * source.gain);
};

let carriedBefore = false;
watchFx(() => {
  const carried = engineCarriesSound();
  if (carried === carriedBefore) return;
  carriedBefore = carried;
  if (source.bypass) syncBackupVolume();
  if (sdkPlayer) sdkVolume(mix.sentGain ?? toGain(state.volume)).catch((error) => log(`volume : changement de sortie refusé (${error.name})`));
});

const syncBackupVolume = () => fallbackCall('setVolume', playerShare(toGain(state.volume)));

function bypassSource(bypass) {
  if (source.bypass === bypass) return;
  source.bypass = bypass;
  armSource();
}

async function armSource() {
  const turn = ++source.turn;
  const target = !source.bypass && source.trips < SOURCE_TRIPS_MAX ? source.offered : 1;
  if (target >= 1) {
    send('fx_source', { gain: 1 });
    source.gain = 1;
    if (sdkPlayer) await sdkVolume(mix.sentGain ?? toGain(state.volume)).catch((error) => log(`capture : volume refusé (${error.name})`));
    return;
  }
  source.gain = target;
  if (sdkPlayer) await sdkVolume(mix.sentGain ?? toGain(state.volume)).catch((error) => log(`capture : volume refusé (${error.name})`));
  await sleep(SOURCE_SETTLE_MS);
  if (turn !== source.turn) return;
  send('fx_source', { gain: target });
  log('capture : son de l’app atténué, le moteur compense');
}

on('fx_state', (payload) => {
  const offered = payload?.state === 'ok' && payload.sourceGain > 0 && payload.sourceGain < 1 ? payload.sourceGain : 1;
  if (offered === source.offered) return;
  source.offered = offered;
  armSource();
});

on('fx_source_trip', () => {
  if (source.bypass) return;
  source.trips += 1;
  log(`capture : son non atténué, compensation redemandée (${source.trips}/${SOURCE_TRIPS_MAX})`);
  armSource();
});

function sendGain() {
  const gain = mix.muted ? 0 : toGain(state.volume) * mix.fade;
  const atEnd = mix.muted || mix.fade === 1 || mix.fade === 0;
  if (!sdkPlayer || gain === mix.sentGain) return;
  if (!atEnd && mix.sentGain !== null && Math.abs(gain - mix.sentGain) < MIX_GAIN_STEP) return;
  mix.sentGain = gain;
  sdkVolume(gain).catch((error) => log(`mix : volume refusé (${error.name})`));
}

function setFade(value) {
  if (value === mix.fade) return;
  mix.fade = value;
  sendGain();
}

// Courbe douce (quart de sinusoïde) : la baisse s'entend peu au début et s'accélère vers la fin.
const fadeCurve = (ratio) => Math.sin(Math.min(1, Math.max(0, ratio)) * (Math.PI / 2));

// Pas de fondu : mix coupé, pause, répétition d'un titre, titre trop court, ou rampe annulée par l'utilisateur sur ce titre.
// Sans état du SDK (lecture sur un autre appareil), « pending » ou l'absence de titre l'excluent aussi.
function canFade() {
  const uri = state.track?.uri;
  return Boolean(transitionMode()) && !state.pending && !state.paused && Boolean(uri) && uri !== mix.blockedUri && state.repeat !== 'track' && state.duration >= MIX_MIN_TRACK_MS;
}

const ratioOf = (value) => Math.min(1, Math.max(0, value));
const steppedRate = (progress) => 1 + Math.round(((MIX_RATE_PEAK - 1) * ratioOf(progress)) / MIX_RATE_STEP) * MIX_RATE_STEP;

function setTransition(fade, rate) {
  setFade(fade);
  setTransitionRate(rate);
}

function readTempos() {
  try {
    const stored = JSON.parse(localStorage.getItem(BPM_STORAGE_KEY) ?? '[]');
    return new Map(stored.filter((entry) => Array.isArray(entry) && TRACK_URI_PATTERN.test(entry[0]) && Number.isFinite(entry[1])));
  } catch {
    return new Map();
  }
}

const tempo = { known: readTempos(), uri: null, samples: [], asked: new Set(), refused: false };

function median(values) {
  const sorted = values.slice().sort((low, high) => low - high);
  return sorted[Math.floor(sorted.length / 2)];
}

// Le moteur mesure ce qui sort des enceintes : on retire la vitesse de lecture pour garder le tempo propre au titre.
function recordTempo({ bpm, confidence }) {
  const uri = state.track?.uri;
  if (!uri || mix.stage || state.paused || state.pending || peek.active || confidence < BPM_MIN_CONFIDENCE) return;
  const position = mediaPosition();
  if (position < BPM_SETTLE_MS || position > state.duration - MIX_CUT_END_MS) return;
  if (tempo.uri !== uri) {
    tempo.uri = uri;
    tempo.samples = [];
  }
  tempo.samples.push(bpm / effectiveRate());
  if (tempo.samples.length < BPM_MIN_SAMPLES) return;
  tempo.known.delete(uri);
  tempo.known.set(uri, median(tempo.samples));
  if ((tempo.samples.length - BPM_MIN_SAMPLES) % BPM_SAVE_EVERY !== 0) return;
  while (tempo.known.size > BPM_CACHE_LIMIT) tempo.known.delete(tempo.known.keys().next().value);
  localStorage.setItem(BPM_STORAGE_KEY, JSON.stringify([...tempo.known]));
}

// Tempo annoncé par Spotify, pour caler un titre jamais écouté. Refusé aux applications récentes : au premier refus, on n'insiste plus.
async function fetchTempo(uri) {
  if (tempo.refused || !uri || !TRACK_URI_PATTERN.test(uri) || tempo.known.has(uri) || tempo.asked.has(uri)) return;
  tempo.asked.add(uri);
  try {
    const features = await get(`/v1/audio-features/${uri.split(':')[2]}`);
    if (Number.isFinite(features?.tempo) && features.tempo > 0 && !tempo.known.has(uri)) tempo.known.set(uri, features.tempo);
  } catch (error) {
    tempo.refused = true;
    log(`mix : tempo Spotify indisponible (${error.status ?? error.name})`);
  }
}

function pick(values, except) {
  const pool = values.filter((value) => value !== except);
  return pool[Math.floor(Math.random() * pool.length)];
}

// Deux tempos à l'octave l'un de l'autre se mixent tels quels : l'écart est ramené entre -30 % et +41 %.
function tempoRatio(from, to) {
  let ratio = from / to;
  while (ratio > Math.SQRT2) ratio /= 2;
  while (ratio < Math.SQRT1_2) ratio *= 2;
  return ratio;
}

// Choisit le fondu : tempos proches, le titre entrant est calé sur le sortant ; trop éloignés, on casse ; inconnus, au hasard sans casse.
function planTransition(uri) {
  const from = tempo.known.get(uri) ?? null;
  const to = tempo.known.get(mix.nextUri) ?? null;
  const ratio = from && to ? tempoRatio(from, to) : null;
  const synced = ratio !== null && Math.abs(ratio - 1) <= MIX_SYNC_MAX;
  const kind = pick(ratio === null || synced ? MIX_KINDS_SMOOTH : MIX_KINDS_CLASH, mix.lastKind);
  mix.lastKind = kind;
  return { kind, beatSeconds: from ? 60 / (from * getRate()) : null, rate: synced ? ratio : 1 };
}

const getRate = () => effectiveRate() / (mix.stage === STAGE_AHEAD || mix.stage === STAGE_SEALED ? mix.factor : 1);

function endStage() {
  if (mix.stage && mix.stage !== STAGE_ASKING) triggerTransition({ kind: 'cancel' });
  mix.stage = null;
  mix.plan = null;
}

// Demande au lecteur de prendre de l'avance ; le moteur ne compense qu'une fois la vitesse réellement prise.
function beginAhead(uri, factor) {
  mix.stage = STAGE_ASKING;
  mix.stageUri = uri;
  mix.factor = factor;
  mix.askedAt = performance.now();
  setTransitionRate(factor);
}

onTransitionRate((factor) => {
  if (mix.stage !== STAGE_ASKING || factor !== mix.factor) return;
  triggerTransition({ kind: 'preroll', factor });
  mix.aheadFrom = mediaPosition();
  mix.stage = STAGE_AHEAD;
  log(`mix : avance de lecture ×${factor}, ${mix.reserveMs / 1000} s de fondu`);
});

// Le lecteur arrive au bout du titre et passera seul au suivant (un saut commandé d'ici lui fait lever une erreur) :
// la réserve finit de se jouer pendant ce temps.
function seal(uri) {
  triggerTransition({ kind: 'seal' });
  mix.stage = STAGE_SEALED;
  mix.sealedAt = performance.now();
  mix.plan = planTransition(uri);
}

function enter(uri) {
  const plan = mix.plan;
  const start = () => {
    if (mix.stage !== STAGE_CROSS || mix.plan !== plan || state.track?.uri !== uri) return;
    mix.crossAt = performance.now();
    triggerTransition({ kind: plan.kind, beatSeconds: plan.beatSeconds });
    log(`mix : fondu ${plan.kind}, vitesse du titre entrant ${plan.rate.toFixed(3)}`);
  };
  if (state.position >= MIX_SKIP_INTRO_MS) start();
  else sdkPlayer.seek(MIX_SKIP_INTRO_MS).catch((error) => log(`mix : saut de l'intro refusé (${error.name})`)).then(start);
}

// Entre deux titres, le lecteur se dit brièvement en pause : ce n'est pas un geste de l'utilisateur.
const changingTrack = () => mix.stage === STAGE_SEALED && performance.now() - mix.sealedAt < MIX_SEAL_GRACE_MS;

// Vrai fondu par le moteur. Renvoie false quand il ne s'en occupe pas : le fondu de volume prend alors le relais.
function nativeTick(uri, position) {
  if (mix.stage === STAGE_CROSS) {
    if (mix.crossAt === null) return true;
    const settled = ratioOf((performance.now() - mix.crossAt - mix.plan.holdMs) / MIX_RETURN_MS);
    const offset = (mix.plan.rate - 1) * (1 - settled);
    setTransition(1, settled === 0 ? mix.plan.rate : 1 + Math.round(offset / MIX_RATE_STEP) * MIX_RATE_STEP);
    if (settled === 1) {
      mix.stage = null;
      mix.plan = null;
    }
    return true;
  }
  if (mix.stage === STAGE_SEALED) return true;
  if (mix.stage === STAGE_ASKING && performance.now() - mix.askedAt > MIX_ASK_TIMEOUT_MS) {
    log('mix : le lecteur n’a pas pris la vitesse demandée, fondu simple');
    endStage();
    setTransitionRate(1);
    return false;
  }
  if (mix.stage) {
    if (position >= state.duration - MIX_SEAL_MS && mix.stage === STAGE_AHEAD) seal(uri);
    return true;
  }
  const factor = engineReady() ? aheadFactor() : null;
  if (!factor || mix.fade < 1 || mix.fadeInUri === uri) return false;
  const startAt = state.duration - MIX_SEAL_MS - (mix.reserveMs * factor) / (factor - 1);
  if (position < startAt) return false;
  if (position > startAt + MIX_LATE_MS) return false;
  beginAhead(uri, factor);
  return true;
}

// Appelé au plus dix fois par seconde : volume et tempo sont recalculés à partir de la position, sans minuterie propre.
function mixTick() {
  if (peek.active || changingTrack()) return;
  if (!canFade()) {
    if (mix.stage) endStage();
    setTransition(1, 1);
    return;
  }
  const uri = state.track.uri;
  const position = mediaPosition();
  if (!state.mix) {
    volumeCrossfade(uri, position);
    return;
  }
  if (nativeTick(uri, position)) return;
  const cutAt = state.duration - MIX_CUT_END_MS;
  if (position >= cutAt) {
    cutToNext(uri);
    setTransition(MIX_FLOOR, MIX_RATE_PEAK);
    return;
  }
  const leaving = ratioOf((position - (cutAt - MIX_OUT_MS)) / MIX_OUT_MS);
  if (leaving > 0) {
    setTransition(1 - (1 - MIX_FLOOR) * fadeCurve(leaving), steppedRate(leaving));
    return;
  }
  if (mix.fadeInUri === uri) {
    const arriving = ratioOf((position - MIX_SKIP_INTRO_MS) / MIX_IN_MS);
    setTransition(MIX_FLOOR + (1 - MIX_FLOOR) * fadeCurve(arriving), steppedRate(1 - arriving));
    return;
  }
  setTransition(1, 1);
}

// Fondu classique : la fin descend, le début du titre suivant remonte vite, chaque titre va à son terme.
function volumeCrossfade(uri, position) {
  const length = crossfadeMs();
  const leaving = ratioOf((position - (state.duration - length)) / length);
  if (leaving > 0) {
    setTransition(1 - (1 - CROSSFADE_FLOOR) * fadeCurve(leaving), 1);
    return;
  }
  if (mix.fadeInUri === uri) {
    setTransition(CROSSFADE_FLOOR + (1 - CROSSFADE_FLOOR) * fadeCurve(ratioOf(position / CROSSFADE_IN_MS)), 1);
    return;
  }
  setTransition(1, 1);
}

// Sans moteur : passe au titre suivant avant la vraie fin, le fondu de volume d'entrée suivra.
function cutToNext(uri) {
  if (mix.cutUri === uri) return;
  mix.cutUri = uri;
  log('mix : fondu simple, passage au titre suivant');
  sdkPlayer?.nextTrack().catch((error) => log(`mix : passage au titre suivant refusé (${error.name})`));
}

// Un geste de l'utilisateur (recherche dans le titre, pause) rend aussitôt le son direct et suspend l'enchaînement pour ce titre.
function cancelFade() {
  mix.blockedUri = state.track?.uri ?? null;
  mix.fadeInUri = null;
  endStage();
  setTransition(1, 1);
}

// L'entrée en fondu ne suit qu'un enchaînement naturel : le titre précédent sortait déjà et personne n'a sauté.
function followTrackChange() {
  const uri = state.track?.uri ?? null;
  if (uri === mix.trackUri) return;
  if (playAskedAt !== null) {
    log(`lecture : titre lancé en ${Math.round(performance.now() - playAskedAt)} ms`);
    playAskedAt = null;
  }
  const natural = Boolean(transitionMode()) && !mix.skipRequested;
  if (natural && (mix.stage === STAGE_SEALED || mix.stage === STAGE_AHEAD)) {
    mix.plan ??= planTransition(mix.trackUri);
    mix.plan.holdMs = mix.reserveMs;
    mix.stage = STAGE_CROSS;
    mix.crossAt = null;
    mix.fadeInUri = null;
    setTransition(1, mix.plan.rate);
    enter(uri);
  } else {
    if (mix.stage) {
      endStage();
      setTransitionRate(1);
    }
    mix.fadeInUri = natural && mix.fade < 1 ? uri : null;
    if (state.mix && mix.fadeInUri && state.position < MIX_SKIP_INTRO_MS) {
      sdkPlayer?.seek(MIX_SKIP_INTRO_MS).catch((error) => log(`mix : saut de l'intro refusé (${error.name})`));
    }
  }
  mix.trackUri = uri;
  mix.reserveMs = reserveFor();
  mix.blockedUri = null;
  mix.cutUri = null;
  mix.skipRequested = false;
}

onTempo(recordTempo);


// Le mix ne se calcule que pendant la lecture : en pause, un dernier passage rend le son direct puis la minuterie s'arrête.
function syncMixTimer() {
  const wanted = Boolean(transitionMode()) && Boolean(state.track) && !state.paused;
  const tickMs = state.mix ? MIX_TICK_MS : CROSSFADE_TICK_MS;
  if (wanted && mix.timer !== null && mix.tickMs !== tickMs) {
    clearInterval(mix.timer);
    mix.timer = null;
  }
  if (wanted === (mix.timer !== null)) return;
  if (wanted) {
    mix.tickMs = tickMs;
    mix.timer = setInterval(mixTick, tickMs);
    return;
  }
  clearInterval(mix.timer);
  mix.timer = null;
  if (transitionMode()) mixTick();
}

function watchMix() {
  syncMixTimer();
  setMixEngine(state.mix);
  if (!transitionMode()) {
    endStage();
    setTransition(1, 1);
  }
}

export const getMixFade = () => mixFade;

// Pour la vue set : ce que le Mix sait des titres à venir, sans rien demander au réseau.
export const tempoOf = (uri) => tempo.known.get(uri) ?? null;

// « synced » : le titre entrant sera calé sur le tempo du sortant ; « clash » : trop éloignés, le rythme est cassé ; « unknown » : fondu sans calage.
export function predictTransition(fromUri, toUri) {
  const from = tempoOf(fromUri);
  const to = tempoOf(toUri);
  if (!from || !to) return { style: 'unknown', ratio: null };
  const ratio = tempoRatio(from, to);
  return { style: Math.abs(ratio - 1) <= MIX_SYNC_MAX ? 'synced' : 'clash', ratio };
}

export function mixLengthLabel() {
  if (mixFade !== MIX_FADE_AUTO) return `${mixFade} s`;
  return `${MIX_RESERVE_MS[0] / 1000} à ${MIX_RESERVE_MS[MIX_RESERVE_MS.length - 1] / 1000} s`;
}

// Position du titre en cours où le prochain enchaînement commencera, ou null si le Mix est coupé.
export function transitionStartMs() {
  if (!state.mix || !state.track || !state.duration) return null;
  const factor = engineReady() ? aheadFactor() : null;
  if (factor && factor > 1) return Math.max(0, state.duration - MIX_SEAL_MS - (mix.reserveMs * factor) / (factor - 1));
  return Math.max(0, state.duration - MIX_CUT_END_MS - MIX_OUT_MS);
}

export const mixInProgress = () => Boolean(mix.stage);

export function setMixFade(id) {
  if (!MIX_FADES.some((fade) => fade.id === id)) return;
  mixFade = id;
  localStorage.setItem(MIX_FADE_KEY, id);
  if (!mix.stage) mix.reserveMs = reserveFor();
  notify();
}

export function setMix(enabled) {
  state.mix = Boolean(enabled);
  localStorage.setItem(MIX_STORAGE_KEY, state.mix ? MIX_ON : MIX_OFF);
  if (!mix.stage) mix.reserveMs = reserveFor();
  watchMix();
  notify();
}

export function setCrossfade(enabled) {
  state.crossfade = Boolean(enabled);
  localStorage.setItem(CROSSFADE_KEY, state.crossfade ? MIX_ON : MIX_OFF);
  if (!mix.stage) mix.reserveMs = reserveFor();
  watchMix();
  notify();
}

export const getCrossfadeLength = () => crossfadeLength;

export function setCrossfadeLength(id) {
  if (!CROSSFADE_LENGTHS.some((length) => length.id === id)) return;
  crossfadeLength = id;
  localStorage.setItem(CROSSFADE_LENGTH_KEY, id);
  if (!mix.stage) mix.reserveMs = reserveFor();
  notify();
}

function notify() {
  syncMixTimer();
  for (const listener of listeners) listener(state);
}

export function subscribe(listener) {
  listeners.add(listener);
  listener(state);
  return () => listeners.delete(listener);
}

// Deux fois par seconde pendant la lecture, fenêtre visible : seule la position a bougé.
export function onTick(listener) {
  tickListeners.add(listener);
  return () => tickListeners.delete(listener);
}

export function getState() {
  return state;
}

// Entre deux événements du SDK, la position est extrapolée localement.
function mediaPosition() {
  if (state.paused || peek.active) return state.position;
  const rate = state.remote || state.backup ? 1 : effectiveRate();
  return Math.min(state.duration, state.position + (performance.now() - lastSync) * rate);
}

// La position est extrapolée depuis le dernier état du lecteur : sans ce recalage, tout le temps
// déjà écoulé serait recompté à la nouvelle vitesse et les paroles partiraient en avance ou en retard.
onRateShift(() => {
  state.position = mediaPosition();
  lastSync = performance.now();
});

// Position entendue : pendant l'avance de lecture d'un enchaînement, le lecteur est en avance sur ce qui sort des enceintes.
export function currentPosition() {
  const position = mediaPosition();
  if (mix.stage !== STAGE_AHEAD && mix.stage !== STAGE_SEALED) return position;
  return mix.aheadFrom + (position - mix.aheadFrom) / mix.factor;
}

// Sens du dernier changement de titre : un retour vers un titre déjà joué retourne les pochettes à l'envers.
const trail = { uri: null, before: [], back: false };

function followTrail(sdkState, uri) {
  const around = sdkState.track_window ?? {};
  if (uri !== trail.uri) {
    const pressedBack = performance.now() - wentBackAt < BACK_WINDOW_MS;
    const returned = trail.before.includes(uri) || (Boolean(trail.uri) && around.next_tracks?.[0]?.uri === trail.uri);
    trail.back = Boolean(uri) && (pressedBack || returned);
    trail.uri = uri;
    log(`changement de titre : ${trail.back ? 'retour' : 'suite'}`);
    wentBackAt = -Infinity;
  }
  trail.before = (around.previous_tracks ?? []).map((track) => track.uri);
}

const shuffleSources = readShuffleSources();
let spotifyShufflePush = { key: null, value: null, at: -Infinity };

function readShuffleSources() {
  try {
    const stored = JSON.parse(localStorage.getItem(SHUFFLE_STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(stored) ? stored.filter((uri) => typeof uri === 'string').slice(-SHUFFLE_SOURCES_MAX) : []);
  } catch {
    log('aléatoire : mémoire par playlist illisible');
    return new Set();
  }
}

const shuffleKey = (sourceUri) => (!sourceUri ? LOOSE_SOURCE : sourceUri.endsWith(':collection') ? LIKED_KEY : sourceUri);

export const shuffleFor = (sourceUri) => shuffleSources.has(shuffleKey(sourceUri));

export const isPlayingSource = (sourceUri) => Boolean(state.track && state.context?.uri) && shuffleKey(state.context.uri) === shuffleKey(sourceUri);

export const getShuffleSources = () => [...shuffleSources];

// Sources en aléatoire reçues d'un autre ordinateur du compte : elles remplacent celles d'ici.
export function replaceShuffleSources(keys) {
  shuffleSources.clear();
  for (const key of keys.slice(-SHUFFLE_SOURCES_MAX)) shuffleSources.add(key);
  try {
    localStorage.setItem(SHUFFLE_STORAGE_KEY, JSON.stringify([...shuffleSources]));
  } catch (error) {
    log(`aléatoire : mémoire non enregistrée (${error.name})`);
  }
  const wanted = shuffleFor(state.context?.uri);
  if (wanted === state.shuffle) return;
  state.shuffle = wanted;
  notify();
  if (state.track && !state.pending && !state.remote) syncSpotifyShuffle(!wanted);
}

function rememberShuffle(sourceUri, enabled) {
  const key = shuffleKey(sourceUri);
  shuffleSources.delete(key);
  if (enabled) shuffleSources.add(key);
  try {
    localStorage.setItem(SHUFFLE_STORAGE_KEY, JSON.stringify([...shuffleSources].slice(-SHUFFLE_SOURCES_MAX)));
  } catch (error) {
    log(`aléatoire : mémoire non enregistrée (${error.name})`);
  }
}

state.shuffle = shuffleFor(state.context?.uri);

// Une liste lancée par l'app est déjà mélangée (ou dans l'ordre) : Spotify ne doit pas la remélanger.
// Un vrai contexte (album, playlist lancée telle quelle) compte sur le mode de Spotify.
function syncSpotifyShuffle(reported) {
  const wanted = state.shuffle && !state.context?.virtual;
  const key = shuffleKey(state.context?.uri);
  if (reported === wanted || !state.deviceId) return;
  const same = spotifyShufflePush.key === key && spotifyShufflePush.value === wanted;
  if (same && performance.now() - spotifyShufflePush.at < MODE_HOLD_MS) return;
  spotifyShufflePush = { key, value: wanted, at: performance.now() };
  setShuffleQuietly(wanted).catch((error) => log(`aléatoire : mode de Spotify non réglé (${error.status ?? error.name})`));
}

function applySdkState(sdkState) {
  // Tant que rien n'a été lancé, le lecteur n'a pas d'état : le titre repris de la dernière session reste affiché.
  if (!sdkState && (state.pending || state.remote)) return;
  // Un état local en pause n'enlève pas la main à l'autre appareil : seul un vrai départ de lecture ici la reprend.
  if (sdkState && state.remote) {
    if (sdkState.paused) return;
    leaveRemote();
  }
  // Le titre cliqué reste affiché tant que le lecteur annonce encore l'ancien.
  if (sdkState && announced) {
    const current = sdkState.track_window?.current_track;
    const reached = current?.uri === announced.uri || current?.linked_from?.uri === announced.uri;
    if (!reached && performance.now() < announced.until) return;
    announced = null;
  }
  state.pending = false;
  if (!sdkState) {
    state.track = null;
    state.context = null;
    state.paused = true;
    notify();
    setTimeout(followRemote, REMOTE_AFTER_LOSS_MS);
    return;
  }
  const current = sdkState.track_window?.current_track ?? null;
  followTrail(sdkState, current?.uri ?? null);
  state.paused = sdkState.paused;
  state.position = sdkState.position;
  state.duration = sdkState.duration;
  state.repeat = settled('repeat', REPEAT_MODES[sdkState.repeat_mode] ?? 'off');
  state.track = current && {
    uri: current.uri,
    linkedUri: current.linked_from?.uri ?? null,
    name: current.name,
    artists: current.artists ?? [],
    album: current.album ?? null,
  };
  const upcoming = sdkState.track_window?.next_tracks?.[0] ?? null;
  mix.nextUri = upcoming?.uri ?? null;
  state.nextTrack = upcoming && { uri: upcoming.uri, name: upcoming.name, artists: upcoming.artists ?? [], album: upcoming.album ?? null, duration_ms: upcoming.duration_ms ?? 0 };
  preloadUpcoming(sdkState.track_window?.next_tracks ?? []);
  reportSkip(sdkState, current);
  if (state.mix) {
    fetchTempo(current?.uri);
    fetchTempo(mix.nextUri);
  }
  const contextUri = sdkState.context?.uri ?? null;
  const contextName = sdkState.context?.metadata?.context_description ?? sdkState.context?.metadata?.name ?? null;
  const likedContext = Boolean(contextUri?.endsWith(':collection'));
  state.context = contextUri && { uri: contextUri, name: typeof contextName === 'string' && contextName ? contextName : likedContext ? LIKED_NAME : knownContextName(contextUri) };
  if (!CONTEXT_URI_PATTERN.test(contextUri ?? '') && !likedContext) {
    state.context = playedSource && listHolds(state.track) ? { ...playedSource, virtual: true } : null;
  }
  if (state.context && !state.context.name) nameContext(state.context.uri);
  state.shuffle = shuffleFor(state.context?.uri);
  if (!peek.active) syncSpotifyShuffle(Boolean(sdkState.shuffle));
  lastSync = performance.now();
  followTrackChange();
  if (state.paused && (mix.fade < 1 || mix.stage) && !changingTrack()) cancelFade();
  saveResume();
  notify();
}

// Les titres suivants sont préparés pendant que le titre en cours joue : pochette décodée, paroles et tempo demandés.
// Au passage au suivant, l'interface les a déjà et les montre sans attendre le lecteur.
const PRELOAD_AHEAD = 2;
const PRELOADED_LIMIT = 40;
const preloaded = new Set();
const upcomingListeners = new Set();

export function onUpcoming(listener) {
  upcomingListeners.add(listener);
  return () => upcomingListeners.delete(listener);
}

function preloadCover(album) {
  const url = album?.images?.reduce((best, image) => ((image.width ?? 0) > (best?.width ?? 0) ? image : best), null)?.url ?? album?.images?.[0]?.url;
  if (!url) return;
  const image = new Image();
  image.decoding = 'async';
  image.src = url;
  image.decode().catch(() => {});
}

function preloadUpcoming(tracks) {
  for (const track of tracks.slice(0, PRELOAD_AHEAD)) {
    if (!track?.uri || preloaded.has(track.uri)) continue;
    preloaded.add(track.uri);
    if (preloaded.size > PRELOADED_LIMIT) preloaded.delete(preloaded.values().next().value);
    preloadCover(track.album);
    if (state.mix) fetchTempo(track.uri);
    for (const listener of upcomingListeners) listener(track);
  }
}

// Temps entre l'appui sur suivant et le son du nouveau titre, relevé dans le journal.
let skipClock = null;
function reportSkip(sdkState, current) {
  if (!skipClock || !current) return;
  if (current.uri === skipClock.from) {
    if (performance.now() - skipClock.at > ANNOUNCE_HOLD_MS) skipClock = null;
    return;
  }
  if (sdkState.paused || sdkState.loading) return;
  log(`suivant : nouveau titre joué en ${Math.round(performance.now() - skipClock.at)} ms`);
  skipClock = null;
}

// Spotify met 0,4 à 1 s à lancer un titre : la barre de lecture et la liste le montrent dès le clic.
const ANNOUNCE_HOLD_MS = 4000;
let announced = null;
export function announce(track) {
  if (!track?.uri || state.remote || state.backup || peek.active || !sdkPlayer) return;
  announced = { uri: track.uri, until: performance.now() + ANNOUNCE_HOLD_MS };
  state.track = { uri: track.uri, linkedUri: null, name: track.name, artists: track.artists ?? [], album: track.album ?? null };
  state.position = 0;
  state.paused = false;
  if (track.duration_ms > 0) state.duration = track.duration_ms;
  lastSync = performance.now();
  notify();
}

function dropAnnounce() {
  if (!announced) return;
  announced = null;
  if (lastSdk) applySdkState(lastSdk);
}

// Licence refusée par Spotify : son lecteur saute le titre, puis le suivant, et toute la liste défile sans un son.
// Au deuxième titre refusé de suite, la lecture s'arrête et le premier reste affiché, prêt à être relancé.
const REFUSED_TRACKS_MAX = 2;
// Le lecteur demande jusqu'à 3 fois la licence d'un titre : au-delà, il le relance en boucle.
const REFUSED_ANSWERS_MAX = 5;
// Avec un secours, le titre refusé y est lu au lieu d'être sauté : inutile d'attendre le suivant.
const REFUSED_ANSWERS_BACKUP = 3;
const STATUS_OUTAGE_MIN = 500;
const REFUSED_HOLD_MS = 10000;
// Après des refus, les lectures suivantes vont droit au secours pendant ce temps, puis Spotify est réessayé.
const LICENSE_DOWN_MS = 5 * 60 * 1000;
let licenseDownUntil = 0;
const refusals = { uris: new Set(), answers: 0, first: null, halted: false, haltedAt: 0, uri: null, since: 0 };
const refusalListeners = new Set();

export function onLicenseRefused(listener) {
  refusalListeners.add(listener);
  return () => refusalListeners.delete(listener);
}

function resetRefusals() {
  refusals.since = performance.now();
  refusals.uris.clear();
  refusals.answers = 0;
  refusals.first = null;
  refusals.halted = false;
}

window.addEventListener('message', (event) => {
  if (event.data?.type !== 'spotirust:license-refused') return;
  // Le lecteur insiste malgré l'arrêt : l'arrêt est redemandé, et tient tant que les refus continuent.
  if (refusals.halted) {
    refusals.haltedAt = performance.now();
    pauseRefused();
    return;
  }
  const status = Number(event.data.status);
  const outage = !status || status >= STATUS_OUTAGE_MIN;
  // Le lecteur de Spotify insiste derrière le secours : il ne doit ni le couper, ni changer le titre choisi.
  if (backupHolds()) {
    if (outage) licenseDownUntil = performance.now() + LICENSE_DOWN_MS;
    pauseRefused();
    return;
  }
  const current = currentOf(lastSdk);
  if (!current?.uri || state.remote || (peek.active && !warm.active)) return;
  // Le titre joue déjà depuis un moment : c'est la licence du suivant, préparé d'avance, qui est refusée.
  if (performance.now() - refusals.since > REFUSED_HOLD_MS) return;
  log(`licence refusée par Spotify (${status}) : ${current.name}`);
  refusals.uris.add(current.uri);
  refusals.answers += 1;
  refusals.first ??= { track: state.track, context: state.context, position: state.position };
  // Au préchauffage, rien n'a été demandé : un seul refus suffit, le titre gardé ne doit pas changer.
  const answersMax = fallback ? REFUSED_ANSWERS_BACKUP : REFUSED_ANSWERS_MAX;
  const known = performance.now() < licenseDownUntil;
  if (outage && refusals.answers >= answersMax) licenseDownUntil = performance.now() + LICENSE_DOWN_MS;
  if (warm.active || known || refusals.uris.size >= REFUSED_TRACKS_MAX || refusals.answers >= answersMax) haltRefused(outage);
});

const pauseRefused = () => sdkPlayer?.pause().catch((error) => log(`arrêt après licences refusées : ${error.name}`));

function haltRefused(outage) {
  const { track, context, position } = refusals.first;
  refusals.halted = true;
  refusals.haltedAt = performance.now();
  if (mix.stage || mix.fade < 1) cancelFade();
  announced = null;
  lastSdk = null;
  Object.assign(state, { track, context, pending: true, paused: true, position, starting: false });
  pauseRefused();
  log('lecture arrêtée : Spotify refuse les licences, les titres défilaient');
  notify();
  if (outage) licenseDownUntil = performance.now() + LICENSE_DOWN_MS;
  if (warm.active && !warm.wanted) return;
  backupAfterRefusal(track, position).catch((error) => {
    log(`secours après licences refusées : ${error.message}`);
    return false;
  }).then((started) => {
    if (!started) for (const listener of refusalListeners) listener({ missing: backupLoad.missing });
  });
}

async function backupAfterRefusal(track, position) {
  if (!track?.uri) return false;
  const offsetUri = playedUris?.find((uri) => uri === track.uri || uri === track.linkedUri) ?? null;
  return startBackup({ uris: offsetUri ? playedUris : null, offsetUri: offsetUri ?? track.uri, positionMs: Math.round(position) });
}

// Le lecteur peut encore sauter un titre avant que l'arrêt prenne effet. Vrai si l'état reçu est à ignorer.
function ignoredWhileHalted(sdkState) {
  if (!refusals.halted) return false;
  if (!sdkState || sdkState.paused) return true;
  if (performance.now() - refusals.haltedAt > REFUSED_HOLD_MS) {
    resetRefusals();
    return false;
  }
  pauseRefused();
  return true;
}

function onSdkState(sdkState) {
  if (ignoredWhileHalted(sdkState)) {
    for (const waiter of [...stateWaiters]) waiter(sdkState);
    return;
  }
  const uri = currentOf(sdkState)?.uri ?? null;
  if (uri !== refusals.uri) Object.assign(refusals, { uri, since: performance.now() });
  lastSdk = sdkState;
  lastSdkAt = performance.now();
  if (backupHolds() && sdkState && !sdkState.paused) {
    if (backupLoad.turn !== null || performance.now() < licenseDownUntil) pauseRefused();
    else leaveBackup();
  }
  if (backupHolds()) return;
  for (const waiter of [...stateWaiters]) waiter(sdkState);
  if (peek.active) return;
  if (peek.ghostUri) {
    if (sdkState?.paused && sdkState.context?.uri === peek.ghostUri) return;
    peek.ghostUri = null;
  }
  applySdkState(sdkState);
}

async function provideToken(callback) {
  const reply = await request('token');
  if (reply.token) {
    callback(reply.token);
    return;
  }
  state.error = reply.error;
  notify();
}

// Le lecteur est recréé de zéro quand une simple reconnexion ne suffit plus : chaque écouteur ignore donc une instance remplacée.
let playerName = null;
let playerWanted = true;
function attachPlayer() {
  const player = new window.Spotify.Player({
    name: playerName,
    getOAuthToken: provideToken,
    volume: playerShare(toGain(state.volume)) * source.gain,
    enableMediaSession: true,
  });
  const listen = (event, handler) => player.addListener(event, (payload) => {
    if (player === sdkPlayer) handler(payload);
  });
  for (const name of ERROR_EVENTS) {
    listen(name, ({ message }) => {
      log(`sdk ${name}: ${message}`);
      state.error = name;
      notify();
    });
  }
  listen('ready', ({ device_id: deviceId }) => {
    state.ready = true;
    state.deviceId = deviceId;
    state.error = null;
    log('sdk ready');
    notify();
    // Après une reconnexion, rien ne joue en douce : le titre repart au prochain appui sur lecture.
    if (!reconnecting) warm.done = prewarm();
  });
  listen('not_ready', () => {
    state.ready = false;
    notify();
    recover('appareil hors ligne');
  });
  listen('autoplay_failed', () => {
    needsActivation = true;
  });
  listen('player_state_changed', onSdkState);
  sdkPlayer = player;
  return player;
}

function createPlayer(name) {
  playerName = name;
  attachPlayer();
  watchMix();
  sdkPlayer.connect().then((connected) => {
    if (!connected) log('sdk connect refused');
  });
  let lastTick = performance.now();
  let lastWall = Date.now();
  setInterval(() => {
    const now = performance.now();
    const elapsed = now - lastTick;
    lastTick = now;
    // Les minuteries s'arrêtent pendant la veille : un grand saut d'horloge veut dire que le Mac vient de se réveiller.
    const wall = Date.now();
    if (wall - lastWall > SLEEP_GAP_MS) checkDevice('réveil');
    lastWall = wall;
    if (state.paused && !sleeping) {
      pausedSince ??= now;
      if (now - pausedSince > SLEEP_AFTER_MS) sleepPlayer();
    } else if (!state.paused) pausedSince = null;
    if (state.paused || peek.active) return;
    if (!state.pending && !excerpts.active && !state.remote) recordListening(state.track, elapsed);
    if (!document.hidden) for (const listener of tickListeners) listener(state);
    if (!state.remote && performance.now() - lastResumeSave > RESUME_SAVE_INTERVAL_MS) saveResume();
  }, TICK_INTERVAL_MS);
  window.addEventListener('pagehide', saveResume);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    wakeAhead();
    checkDevice('retour sur la fenêtre');
    followRemote();
  });
  window.addEventListener('focus', () => {
    wakeAhead();
    if (performance.now() - lastRemotePoll > REMOTE_FRESH_MS) followRemote();
  });
  document.documentElement.addEventListener('mouseenter', wakeAhead);
  window.addEventListener('online', () => checkDevice('réseau revenu'));
  setInterval(() => {
    if (!state.ready) recover('lecteur toujours absent');
  }, WATCHDOG_MS);
  setInterval(() => {
    // En pause, fenêtre cachée comprise : l'appareil oublié est reconnecté avant la prochaine touche média.
    if (!document.hidden || state.paused) checkDevice('contrôle régulier');
  }, DEVICE_CHECK_MS);
  setInterval(() => {
    if (!document.hidden && performance.now() - lastRemotePoll >= remotePollGap()) followRemote();
  }, REMOTE_POLL_MS);
  followRemote();
}

export function start() {
  playerWanted = true;
  if (sdkPlayer) {
    sdkPlayer.connect();
    return;
  }
  if (document.querySelector(`script[src="${SDK_URL}"]`)) return;
  window.onSpotifyWebPlaybackSDKReady = () => deviceName().then(createPlayer);
  if (resume) log(`reprise : dernier titre gardé, ${resume.context ? 'avec sa playlist' : resume.uris ? `avec sa liste de ${resume.uris.length} titres` : 'sans liste'}`);
  const script = document.createElement('script');
  script.src = SDK_URL;
  script.addEventListener('error', () => {
    state.error = 'sdk_unreachable';
    notify();
  });
  document.head.append(script);
}

// Appelé à la déconnexion : le dernier titre mémorisé appartient au compte qui s'en va.
export function stop() {
  localStorage.removeItem(RESUME_STORAGE_KEY);
  playerWanted = false;
  state.pending = false;
  sdkPlayer?.disconnect();
  state.ready = false;
  state.deviceId = null;
  state.track = null;
  state.context = null;
  state.paused = true;
  notify();
}

// WebKit peut exiger un geste de l'utilisateur avant le premier son.
function activateIfNeeded() {
  if (!needsActivation || !sdkPlayer) return;
  sdkPlayer.activateElement();
  needsActivation = false;
}

function requireDevice() {
  if (!state.deviceId) throw new Error('Le lecteur n’est pas encore prêt.');
  return state.deviceId;
}

// Spotify oublie l'appareil sans toujours le dire : « Device not found », mais aussi un « Not found. » tout court.
const isDeviceLost = (error) => error?.status === STATUS_NOT_FOUND;

async function waitReady(timeoutMs) {
  if (state.ready) return true;
  // Prévenu par le lecteur plutôt que par une minuterie : fenêtre cachée, WebKit les ralentit à une par seconde.
  return new Promise((resolve) => {
    const settle = () => {
      clearTimeout(timer);
      listeners.delete(check);
      resolve(state.ready);
    };
    const check = () => state.ready && settle();
    const timer = setTimeout(settle, timeoutMs);
    listeners.add(check);
  });
}

// Après une veille ou une longue pause, Spotify oublie l'appareil sans que le lecteur le remarque toujours.
// D'abord une reconnexion simple, puis un lecteur neuf à chaque essai : l'ancien reste parfois muet pour de bon.
let reconnecting = null;
function reconnect(reason) {
  // Un lecteur déchargé n'a plus de cadre à reconnecter : on le recharge, sinon la reconnexion attendrait sans fin.
  if (sleeping) return wakePlayer();
  reconnecting ??= (async () => {
    log(`lecteur : ${reason}, reconnexion`);
    state.ready = false;
    state.deviceId = null;
    // Le nouvel appareil n'a rien de chargé : le titre affiché repartira de sa position au prochain appui sur lecture.
    if (state.track && !state.remote) {
      state.pending = true;
      state.paused = true;
      lastSdk = null;
    }
    notify();
    for (let attempt = 1; attempt <= RECONNECT_ATTEMPTS; attempt += 1) {
      const stale = sdkPlayer;
      if (attempt === 1) stale.disconnect();
      else {
        stale.disconnect();
        attachPlayer();
      }
      await Promise.race([sdkPlayer.connect(), sleep(RECONNECT_TIMEOUT_MS)]);
      if (await waitReady(RECONNECT_TIMEOUT_MS)) {
        log(`lecteur : reconnecté (essai ${attempt})`);
        return;
      }
      await sleep(RECONNECT_BACKOFF_MS * attempt);
    }
    log('lecteur : reconnexion impossible pour le moment');
    throw new Error(RECONNECT_FAILED);
  })().finally(() => {
    reconnecting = null;
  });
  return reconnecting;
}

// Le cadre porte tout le lecteur ; le script, rejoué au réveil, en recrée un neuf.
function unloadSdk() {
  state.ready = false;
  state.deviceId = null;
  sdkPlayer.disconnect();
  for (const frame of document.querySelectorAll(SDK_FRAME_SELECTOR)) frame.remove();
  document.querySelector(`script[src="${SDK_URL}"]`)?.remove();
}

// Le lecteur déchargé n'a rien à reconnecter : il est rechargé au retour sur l'app ou à la prochaine commande.
function sleepPlayer() {
  if (sleeping || commandsRunning > 0 || playsRunning > 0 || starting || !sdkPlayer || reconnecting || state.remote || state.backup || !state.paused || warm.active || peek.active || mix.stage) return;
  sleeping = true;
  log('lecteur : déchargé après 30 min de pause');
  if (state.track) {
    state.pending = true;
    lastSdk = null;
  }
  unloadSdk();
  // Sans lecteur, macOS donnerait la touche Lecture à Apple Music : l'app garde la place, en pause.
  send('media_keys', { on: true, title: state.track?.name ?? '', artist: state.track?.artists?.map((artist) => artist.name).join(', ') ?? '' });
  notify();
}

async function loadSdk() {
  let timer;
  await new Promise((resolve, reject) => {
    window.onSpotifyWebPlaybackSDKReady = () => {
      attachPlayer();
      sdkPlayer.connect();
      resolve();
    };
    const script = document.createElement('script');
    script.src = SDK_URL;
    script.addEventListener('error', () => reject(new Error('sdk_unreachable')), { once: true });
    document.head.append(script);
    timer = setTimeout(() => reject(new Error('sdk_timeout')), WAKE_TIMEOUT_MS);
  }).finally(() => clearTimeout(timer));
  if (!(await waitReady(RECONNECT_TIMEOUT_MS))) throw new Error('lecteur muet');
}

// Tant que le rechargement échoue (réseau pas encore revenu), le lecteur reste déchargé : le prochain clic repart de zéro.
function wakePlayer() {
  if (!sleeping) return Promise.resolve();
  waking ??= (async () => {
    const started = performance.now();
    for (let attempt = 1; attempt <= WAKE_ATTEMPTS; attempt += 1) {
      log(`lecteur : rechargement (essai ${attempt})`);
      try {
        await loadSdk();
        sleeping = false;
        pausedSince = null;
        send('media_keys', { on: false });
        log(`lecteur : rechargé en ${Math.round(performance.now() - started)} ms`);
        return;
      } catch (error) {
        log(`lecteur : rechargement en échec (${error.message})`);
        unloadSdk();
        if (attempt < WAKE_ATTEMPTS) await sleep(RECONNECT_BACKOFF_MS * attempt);
      }
    }
    throw new Error(RECONNECT_FAILED);
  })().finally(() => {
    waking = null;
  });
  return waking;
}

// Retour sur l'app : le lecteur est rechargé et préchauffé avant le clic, qui n'a plus à attendre.
function wakeAhead() {
  if (sleeping && !waking && playerWanted) wakePlayer().catch(() => {});
}

function recover(reason) {
  if (!sdkPlayer || !playerWanted || reconnecting || sleeping) return;
  reconnect(reason).catch(() => {});
}

// Spotify garde la liste des appareils vivants : si le nôtre n'y est plus, le lecteur est reconnecté avant le prochain clic.
let checkingDevice = false;
async function checkDevice(reason) {
  if (!sdkPlayer || !playerWanted || reconnecting || checkingDevice || sleeping) return;
  if (!state.ready || !state.deviceId) {
    recover(reason);
    return;
  }
  checkingDevice = true;
  try {
    const reply = await get('/v1/me/player/devices');
    const known = (reply?.devices ?? []).some((device) => device.id === state.deviceId);
    if (!known) recover(`${reason}, appareil oublié par Spotify`);
  } catch (error) {
    log(`lecteur : contrôle de l'appareil impossible (${error.status ?? error.name})`);
  } finally {
    checkingDevice = false;
  }
}

async function withDevice(run) {
  commandsRunning += 1;
  try {
    if (sleeping) await wakePlayer();
    if (reconnecting) await reconnecting;
    else if (sdkPlayer && !state.deviceId && !(await waitReady(RECONNECT_TIMEOUT_MS))) await reconnect('lecteur absent');
    try {
      return await run(requireDevice());
    } catch (error) {
      if (!sdkPlayer || !isDeviceLost(error)) throw error;
      await reconnect('appareil perdu');
      return run(requireDevice());
    }
  } finally {
    commandsRunning -= 1;
  }
}

// Lecture sur un autre appareil (autre instance, app Spotify, enceinte) : l'app l'affiche et la pilote, sans jouer ici.
let remoteHoldUntil = -Infinity;
let remoteTurn = 0;
let remoteVolumeTimer = null;
let remoteEndTimer = null;
let remoteCommandAt = -Infinity;

const playsHere = () => Boolean(lastSdk) && !lastSdk.paused && !state.remote;

function remoteContext(context, item) {
  if (!context?.uri) return null;
  if (context.uri.endsWith(':collection')) return { uri: context.uri, name: LIKED_NAME };
  const name = context.uri === item.album?.uri ? item.album.name : knownContextName(context.uri);
  if (!name) nameContext(context.uri);
  return { uri: context.uri, name };
}

// Le lecteur de Spotify ne donne souvent pas le nom d'une playlist qui n'est pas à soi : il est retrouvé dans la
// bibliothèque, sinon demandé une fois à l'API, pour que « En cours dans » ne reste jamais sans nom.
const CONTEXT_PATHS = { playlist: 'playlists', album: 'albums', artist: 'artists' };
const contextNames = new Map();

function knownContextName(uri) {
  const [, kind, id] = uri?.split(':') ?? [];
  return contextNames.get(uri) || (kind === 'playlist' ? knownPlaylist(id)?.name : null) || null;
}

async function nameContext(uri) {
  const [, kind, id] = uri.split(':');
  if (!CONTEXT_PATHS[kind] || contextNames.has(uri)) return;
  contextNames.set(uri, null);
  let name = null;
  try {
    const body = await get(`/v1/${CONTEXT_PATHS[kind]}/${id}`, kind === 'playlist' ? { fields: 'name' } : {});
    name = typeof body?.name === 'string' && body.name ? body.name : null;
  } catch (error) {
    log(`nom du contexte introuvable : ${error.status ?? error.name}`);
  }
  if (!name) {
    contextNames.delete(uri);
    return;
  }
  contextNames.set(uri, name);
  if (state.context?.uri === uri && !state.context.name) {
    state.context = { ...state.context, name };
    notify();
  }
}

function mirrorRemote(data) {
  const { device, item } = data;
  if (!state.remote) log('lecture sur un autre appareil : affichée ici');
  state.remote = { id: device.id ?? null, name: device.name || REMOTE_UNKNOWN };
  if (Number.isFinite(device.volume_percent) && device.supports_volume !== false && !remoteVolumeTimer) state.volume = device.volume_percent / 100;
  state.pending = false;
  const sameContext = state.context?.uri === data.context?.uri && state.context?.name;
  state.track = { uri: item.uri, linkedUri: item.linked_from?.uri ?? null, name: item.name, artists: item.artists ?? [], album: item.album ?? null };
  state.context = sameContext ? state.context : remoteContext(data.context, item);
  state.duration = item.duration_ms ?? 0;
  state.nextTrack = null;
  state.repeat = settled('repeat', REPEAT_MODES.includes(data.repeat_state) ? data.repeat_state : state.repeat);
  // Juste après une commande, Spotify renvoie parfois encore l'ancien état : la bascule affichée est gardée.
  if (performance.now() - remoteCommandAt > REMOTE_SETTLE_MS * 2) state.paused = !data.is_playing;
  state.position = data.progress_ms ?? 0;
  lastSync = performance.now();
  followRemoteEnd();
  notify();
}

// Fin de titre proche : relu juste après, pour afficher le suivant sans attendre le prochain sondage.
function followRemoteEnd() {
  clearTimeout(remoteEndTimer);
  const left = state.duration - state.position;
  if (state.paused || document.hidden || left <= 0 || left > REMOTE_POLL_MS) return;
  remoteEndTimer = setTimeout(followRemote, left + REMOTE_SETTLE_MS);
}

// L'autre appareil s'est arrêté : son dernier titre reste affiché, prêt à reprendre ici.
function leaveRemote() {
  if (!state.remote) return;
  state.remote = null;
  clearTimeout(remoteEndTimer);
  clearTimeout(remoteVolumeTimer);
  remoteVolumeTimer = null;
  state.volume = readStoredVolume();
  state.position = mediaPosition();
  state.paused = true;
  state.pending = Boolean(state.track);
  if (state.pending) saveResume();
  log('lecture sur un autre appareil : terminée');
  notify();
}

let lastRemotePoll = 0;
// Dernière vraie réponse : une demande partie mais sans retour ne prouve pas que rien ne joue ailleurs.
let lastRemoteAnswer = -Infinity;
let remoteQuietSince = performance.now();

function remotePollGap() {
  if (state.remote || playsHere()) return REMOTE_POLL_MS;
  return performance.now() - remoteQuietSince < REMOTE_QUIET_AFTER_MS ? REMOTE_QUIET_POLL_MS : REMOTE_IDLE_POLL_MS;
}

export async function followRemote() {
  if (peek.active || warm.active || performance.now() < remoteHoldUntil) return;
  if (playsHere()) {
    remoteQuietSince = performance.now();
    return;
  }
  lastRemotePoll = performance.now();
  const turn = ++remoteTurn;
  let data;
  try {
    data = await get('/v1/me/player');
  } catch (error) {
    log(`lecture distante illisible (${error.status ?? error.name})`);
    return;
  }
  lastRemoteAnswer = performance.now();
  if (turn !== remoteTurn || playsHere() || performance.now() < remoteHoldUntil) return;
  const device = data?.device;
  const elsewhere = Boolean(device) && (!device.id || device.id !== state.deviceId);
  if (elsewhere && TRACK_URI_PATTERN.test(data.item?.uri ?? '')) {
    mirrorRemote(data);
    remoteQuietSince = performance.now();
  } else if (state.remote) {
    leaveRemote();
    remoteQuietSince = performance.now();
  }
}

// Avant de reprendre l'ancien titre d'ici : si un autre appareil joue, c'est sa lecture qui s'affiche, et rien ne la coupe.
async function playingElsewhere() {
  if (performance.now() - lastRemoteAnswer < REMOTE_FRESH_MS) return false;
  const turn = playTurn;
  let data;
  try {
    data = await Promise.race([get('/v1/me/player'), sleep(REMOTE_CHECK_MS)]);
  } catch (error) {
    log(`lecture distante illisible (${error.status ?? error.name})`);
    return false;
  }
  const device = data?.device;
  if (turn !== playTurn || !data?.is_playing || !device || device.id === state.deviceId || !TRACK_URI_PATTERN.test(data.item?.uri ?? '')) return false;
  lastRemotePoll = performance.now();
  mirrorRemote(data);
  log('reprise : ignorée, un autre appareil joue déjà');
  return true;
}

async function remoteCommand(send) {
  remoteCommandAt = performance.now();
  try {
    await send();
  } finally {
    setTimeout(followRemote, REMOTE_SETTLE_MS);
  }
}

async function remoteToggle() {
  state.position = mediaPosition();
  lastSync = performance.now();
  state.paused = !state.paused;
  notify();
  await remoteCommand(() => put(state.paused ? '/v1/me/player/pause' : '/v1/me/player/play'));
}

// Le volume réglé ici part vers l'autre appareil, sans toucher à celui de l'app.
function remoteVolume(volume) {
  state.volume = volume;
  notify();
  clearTimeout(remoteVolumeTimer);
  remoteVolumeTimer = setTimeout(() => {
    remoteVolumeTimer = null;
    put('/v1/me/player/volume', { query: { volume_percent: Math.round(volume * 100) } })
      .catch((error) => log(`volume de l'autre appareil refusé (${error.status ?? error.name})`));
  }, REMOTE_VOLUME_DELAY_MS);
}

const sendPlay = (body) => withDevice((device) => put('/v1/me/player/play', { query: { device_id: device }, body }));

const playRequests = new Set();
// Prévenu à chaque lecture demandée par l'interface : la liste latérale y repère d'où elle part.
export function onPlayRequest(listener) {
  playRequests.add(listener);
  return () => playRequests.delete(listener);
}

const STATUS_RATE_LIMITED = 429;
const STATUS_SERVER_ERROR = 500;

// Spotify bloque l'app ou ne joint plus son lecteur : Crossfade prend le relais, s'il est relié et autorisé.
function backupWorthy(error) {
  const status = Number(error?.status);
  return !status || status === STATUS_RATE_LIMITED || status >= STATUS_SERVER_ERROR || error?.message === RECONNECT_FAILED;
}

async function spotifyBlocked() {
  if (performance.now() < licenseDownUntil) return true;
  const usage = await request('api_usage').catch(() => null);
  return Boolean(usage?.blockedSeconds);
}

// La liste affichée sert de file : c'est d'elle que le titre a été lancé.
function visibleUris() {
  return [...new Set([...document.querySelectorAll('.track[data-uri]')].map((row) => row.dataset.uri))];
}

// Lecture de secours fournie par un plugin (Crossfade) : sans plugin, Spotify reste seul et rien ne change.
let fallback = null;
// Titre en cours de chargement sur le secours (`turn` nul : aucun), et vrai s'il n'y existe pas.
const backupLoad = { turn: null, uri: null, missing: false };
const backupHolds = () => state.backup || backupLoad.turn !== null;

const fallbackCall = (method, ...args) => (fallback && typeof fallback[method] === 'function' ? fallback[method](...args) : undefined);

export function registerFallback(provider) {
  if (!provider || typeof provider.play !== 'function') throw new Error('secours : il faut au moins une fonction play');
  if (fallback) leaveBackup();
  fallback = provider;
  provider.onState?.(applyFallbackState);
  return () => {
    if (fallback !== provider) return;
    leaveBackup();
    fallback = null;
    notify();
  };
}

async function backupAvailable() {
  if (!fallback) return false;
  try {
    return Boolean(await (fallback.available?.() ?? true));
  } catch (error) {
    log(`secours : état illisible (${error.message})`);
    return false;
  }
}

async function startBackup({ uris, offsetUri, offsetIndex, positionMs }) {
  if (!fallback) return false;
  let list = uris ?? visibleUris();
  let index = offsetUri ? list.indexOf(offsetUri) : offsetIndex ?? 0;
  if (offsetUri && index < 0) {
    list = [offsetUri];
    index = 0;
  }
  const turn = playTurn;
  Object.assign(backupLoad, { turn, uri: offsetUri, missing: false });
  try {
    if (!(await backupAvailable())) return false;
    return await loadBackup(turn, list, index, positionMs ?? 0);
  } finally {
    if (backupLoad.turn === turn) {
      backupLoad.turn = null;
      state.starting = false;
      notify();
    }
  }
}

async function loadBackup(turn, list, index, position) {
  bypassSource(true);
  syncBackupVolume();
  fallbackState = null;
  if (sdkPlayer && lastSdk && !lastSdk.paused) sdkPlayer.pause().catch(() => {});
  let started = await fallback.play(list, index, position);
  // Le premier chargement peut être coupé avant la fin du téléchargement : le second trouve le titre déjà gardé.
  if (!started && turn === playTurn && !backupLoad.missing && (await backupAvailable())) started = await fallback.play(list, index, position);
  // Un autre titre a été lancé pendant le chargement : c'est lui qui compte, celui-ci ne doit plus rien envoyer.
  if (turn !== playTurn) {
    if (started && !state.backup && backupLoad.turn === turn && !(await spotifyBlocked())) {
      fallbackCall('stop');
      bypassSource(false);
    }
    return true;
  }
  if (started) {
    state.backup = true;
    state.pending = false;
    // Le secours a annoncé son titre avant d'être actif : cette annonce est reprise maintenant.
    if (fallbackState) applyFallbackState(fallbackState);
    log('lecture de secours lancée');
  } else {
    leaveBackup();
    bypassSource(false);
  }
  return started;
}

// Un bouton pressé pendant le chargement s'adresse déjà au secours, pas au lecteur de Spotify.
function claimBackup() {
  if (backupLoad.turn === null) return;
  playTurn += 1;
  backupLoad.turn = null;
  state.backup = true;
  state.pending = false;
  state.starting = false;
}

function leaveBackup() {
  if (!state.backup) return;
  state.backup = false;
  fallbackCall('stop');
  bypassSource(false);
}

let fallbackState = null;

function applyFallbackState(update) {
  fallbackState = update;
  if (backupLoad.turn !== null && backupLoad.uri && update.track && update.track.uri !== backupLoad.uri) {
    // Le titre choisi n'existe pas sur le secours, qui passe au suivant : mieux vaut s'arrêter que jouer autre chose.
    if (!backupLoad.missing) log('secours : titre choisi introuvable');
    backupLoad.missing = true;
    fallbackState = null;
    fallbackCall('stop');
    return;
  }
  if (!backupHolds()) return;
  const { track, paused, position, duration } = update;
  if (!state.backup) state.starting = true;
  state.track = track && { uri: track.uri, linkedUri: null, name: track.name, artists: track.artists, album: track.album };
  state.nextTrack = null;
  state.paused = paused;
  state.position = position;
  state.duration = duration;
  lastSync = performance.now();
  notify();
}

export async function play(options = {}) {
  playTurn += 1;
  playsRunning += 1;
  // Un titre lancé pendant le préchauffage l'emporte : le son revient et rien ne le remettra en pause.
  if (warm.active) endWarm();
  try {
    await startPlay(options);
  } finally {
    playsRunning -= 1;
  }
}

async function startPlay({ contextUri = null, uris = null, offsetUri = null, offsetIndex = null, positionMs = null, source = null } = {}) {
  // Un autre appareil joue : le titre choisi part sur lui, comme depuis l'app Spotify.
  const target = state.remote;
  const send = target ? (playBody) => remoteCommand(() => put('/v1/me/player/play', { query: target.id ? { device_id: target.id } : {}, body: playBody })) : sendPlay;
  if (!target) {
    activateIfNeeded();
    remoteHoldUntil = performance.now() + REMOTE_HOLD_MS;
  }
  for (const listener of playRequests) listener(contextUri);
  playAskedAt = performance.now();
  resetRefusals();
  mix.skipRequested = true;
  // Un titre lancé pendant une lecture éclair l'emporte : elle ne restaurera pas l'ancien.
  peek.overridden = peek.active;
  playedUris = contextUri ? null : cleanUris(uris);
  playedSource = contextUri ? null : source;
  const body = {};
  if (contextUri) body.context_uri = contextUri;
  if (uris) body.uris = uris;
  if (offsetUri) body.offset = { uri: offsetUri };
  else if (offsetIndex !== null) body.offset = { position: offsetIndex };
  if (positionMs !== null) body.position_ms = positionMs;
  if (!target && (await spotifyBlocked()) && (await startBackup({ uris, offsetUri, offsetIndex, positionMs }))) return;
  try {
    if (target) await send(body);
    else await changeRecord(() => send(body));
    if (!target) leaveBackup();
  } catch (error) {
    dropAnnounce();
    log(`lecture refusée : ${error.status ?? error.name} ${error.message ?? ''}`.trim());
    if (!target && backupWorthy(error) && (await startBackup({ uris, offsetUri, offsetIndex, positionMs }))) return;
    // L'autre appareil n'est plus joignable : le titre est joué ici.
    if (target && error.status === STATUS_NOT_FOUND) {
      leaveRemote();
      return startPlay({ contextUri, uris, offsetUri, offsetIndex, positionMs, source });
    }
    // Le lecteur reconnecté refuse encore ce titre dans sa playlist (titre retiré, contexte illisible) : il est lu seul.
    if (error.status !== STATUS_NOT_FOUND || !contextUri || !offsetUri) throw error;
    playedUris = cleanUris([offsetUri]);
    await send({ uris: [offsetUri], ...(positionMs !== null ? { position_ms: positionMs } : {}) });
  }
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const currentOf = (sdkState) => sdkState?.track_window?.current_track ?? null;
const playsTrack = (sdkState, uri) => [currentOf(sdkState)?.uri, currentOf(sdkState)?.linked_from?.uri].includes(uri);

function peekError(code) {
  const error = new Error(`lecture éclair : ${code}`);
  error.code = code;
  return error;
}

function within(promise) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('délai dépassé')), PEEK_STEP_MS);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

function waitForState(test, delay = PEEK_STEP_MS) {
  return new Promise((resolve, reject) => {
    const settle = (finish, value) => {
      clearTimeout(timer);
      stateWaiters.delete(check);
      finish(value);
    };
    const check = (sdkState) => {
      if (sdkState && test(sdkState)) settle(resolve, sdkState);
    };
    const timer = setTimeout(() => settle(reject, new Error('délai dépassé')), delay);
    stateWaiters.add(check);
    check(lastSdk);
  });
}

// L'API Web suit le lecteur avec retard : la file est relue tant qu'elle ne commence pas par le titre que le lecteur annonce.
// Au dernier essai, une file qui a au moins quitté l'ancien titre est acceptée (titre remplacé par un équivalent, par exemple).
async function readQueue(staleUri = null) {
  const expected = [currentOf(lastSdk)?.uri, currentOf(lastSdk)?.linked_from?.uri];
  for (let attempt = 0; ; attempt++) {
    const queue = await within(get('/v1/me/player/queue'));
    const tracks = [queue?.currently_playing, ...(queue?.queue ?? [])].filter((item) => item?.type === 'track');
    const first = tracks[0]?.uri;
    if (first && expected.includes(first)) return tracks;
    if (attempt === PEEK_QUEUE_RETRIES) {
      if (first && staleUri && first !== staleUri) return tracks;
      throw new Error('file non mise à jour');
    }
    await sleep(PEEK_QUEUE_RETRY_MS);
  }
}

async function snapshotPlayback() {
  const current = currentOf(lastSdk);
  if (!current) return null;
  const before = {
    trackUri: current.linked_from?.uri ?? current.uri,
    contextUri: lastSdk.context?.uri ?? null,
    position: currentPosition(),
    paused: lastSdk.paused,
    shuffle: Boolean(lastSdk.shuffle),
    uris: null,
  };
  // Sans contexte, la suite n'existe que dans la file : elle est relevée pour être relancée telle quelle.
  if (!before.contextUri) before.uris = (await readQueue()).map((track) => track.uri);
  return before;
}

// Une pause demandée pendant qu'un titre charge est ignorée par le lecteur : on la redemande jusqu'à ce qu'elle prenne.
async function pauseFirmly(test) {
  for (let attempt = 1; ; attempt++) {
    await sdkPlayer.pause();
    try {
      await waitForState(test, PAUSE_RETRY_MS);
      return;
    } catch (error) {
      if (attempt >= PAUSE_ATTEMPTS) throw error;
    }
  }
}

async function restorePlayback(before) {
  if (peek.overridden) return;
  if (!before) {
    await pauseFirmly((sdkState) => sdkState.paused);
    return;
  }
  const positionMs = Math.round(before.position);
  const alone = { uris: before.uris?.length ? before.uris : [before.trackUri], position_ms: positionMs };
  if (before.contextUri) {
    try {
      await within(sendPlay({ context_uri: before.contextUri, offset: { uri: before.trackUri }, position_ms: positionMs }));
    } catch (error) {
      if (!CONTEXT_REFUSED.includes(error.status)) throw error;
      await within(sendPlay(alone));
    }
  } else {
    await within(sendPlay(alone));
  }
  await waitForState((sdkState) => playsTrack(sdkState, before.trackUri));
  if (before.paused) {
    await pauseFirmly((sdkState) => sdkState.paused && playsTrack(sdkState, before.trackUri));
  }
}

// La rétrospective joue ses propres extraits : elle relève la lecture en cours à l'ouverture et la remet en sortant.
// Chaque changement passe par un fondu : le son descend, le titre change, le son remonte.
const EXCERPT_FADE_OUT_MS = 420;
const EXCERPT_FADE_IN_MS = 1100;
const EXCERPT_FADE_STEP_MS = 40;
// Le lecteur met parfois plusieurs secondes à annoncer le nouveau titre : passé ce délai, le son remonte quand même.
const EXCERPT_LAND_MS = 6000;

async function rampExcerpt(target, milliseconds) {
  const from = excerpts.level;
  const started = performance.now();
  while (sdkPlayer) {
    const progress = Math.min(1, (performance.now() - started) / milliseconds);
    excerpts.level = from + (target - from) * progress;
    mix.sentGain = toGain(state.volume) * excerpts.level;
    await sdkVolume(mix.sentGain);
    if (progress >= 1) return;
    await sleep(EXCERPT_FADE_STEP_MS);
  }
}

// Le lecteur renomme souvent les titres (version disponible dans le pays) : on ne peut pas attendre une URI précise.
// Un changement est donc tenu pour arrivé quand un autre titre que celui d'avant joue, chargé.
function landsAfter(previous) {
  const previousId = currentOf(previous)?.id ?? null;
  return (sdkState) => !sdkState.paused && !sdkState.loading && currentOf(sdkState) !== null && currentOf(sdkState).id !== previousId;
}

async function fadeAround(change) {
  const turn = ++excerpts.turn;
  // En pause, il n'y a rien à fondre : le volume est juste mis à zéro avant le changement.
  await rampExcerpt(0, Math.max(1, (state.paused ? 0 : EXCERPT_FADE_OUT_MS) * excerpts.level));
  if (turn !== excerpts.turn) return;
  excerpts.level = 0;
  try {
    const landed = landsAfter(lastSdk);
    await change(landed);
  } finally {
    if (turn === excerpts.turn) await rampExcerpt(1, EXCERPT_FADE_IN_MS);
  }
}

// Lecture relevée par notre propre état : le contexte « webapi » du lecteur n'est pas relançable, la liste jouée l'est.
export async function rememberPlayback() {
  const current = currentOf(lastSdk);
  if (!current) return null;
  const contextUri = CONTEXT_URI_PATTERN.test(lastSdk.context?.uri ?? '') ? lastSdk.context.uri : null;
  const uris = [current.linked_from?.uri, current.uri].filter(Boolean);
  const list = !contextUri && listHolds(state.track) ? [...playedUris] : null;
  return { contextUri, uris, list, position: currentPosition(), paused: lastSdk.paused };
}

// Un extrait ne touche ni à la liste jouée ni à la reprise gardée, et n'est pas compté dans les écoutes.
export function playExcerpt(uri, positionMs) {
  excerpts.active = true;
  activateIfNeeded();
  mix.skipRequested = true;
  return fadeAround(async (landed) => {
    await sendPlay({ uris: [uri], position_ms: positionMs });
    await waitForState(landed, EXCERPT_LAND_MS).catch(() => log('extrait : titre non confirmé par le lecteur'));
  });
}

async function resumeBefore(before, landed) {
  if (!before) {
    await pauseFirmly((sdkState) => sdkState.paused);
    return;
  }
  const positionMs = Math.round(before.position);
  const [trackUri] = before.uris;
  const alone = { uris: [trackUri], position_ms: positionMs };
  if (before.contextUri) {
    try {
      await sendPlay({ context_uri: before.contextUri, offset: { uri: trackUri }, position_ms: positionMs });
    } catch (error) {
      if (!CONTEXT_REFUSED.includes(error.status)) throw error;
      await sendPlay(alone);
    }
  } else {
    const offsetUri = before.list?.find((uri) => before.uris.includes(uri));
    await sendPlay(offsetUri ? { uris: before.list, offset: { uri: offsetUri }, position_ms: positionMs } : alone);
  }
  await waitForState(landed, EXCERPT_LAND_MS).catch(() => log('rétrospective : retour du titre non confirmé par le lecteur'));
  if (before.paused) await pauseFirmly((sdkState) => sdkState.paused);
}

export async function restoreRemembered(before) {
  try {
    await fadeAround((landed) => resumeBefore(before, landed));
  } finally {
    excerpts.active = false;
  }
}

// Préchauffage : le premier titre d'une session met plusieurs secondes à sortir (licence, mise en tampon).
// Au lancement, le titre repris est donc joué son coupé puis remis en pause à sa position : le premier appui sur lecture est immédiat.
// Rien n'est fait si Spotify joue déjà ailleurs, pour ne pas lui prendre la lecture.
const WARM_PLAY_MS = 8000;

function endWarm() {
  warm.active = false;
  warm.wanted = false;
  peek.active = false;
  peek.overridden = false;
  mix.muted = false;
  state.starting = false;
  sendGain();
}

async function prewarm() {
  // Le lecteur a été rechargé par un clic : ce clic lance déjà le titre, le préchauffage le remettrait en pause.
  if (warm.active || playsRunning > 0 || !state.pending || !state.track || !sdkPlayer) return;
  const started = performance.now();
  const turn = playTurn;
  const { uri } = state.track;
  const position = Math.round(state.position);
  let failed = false;
  try {
    const remote = await get('/v1/me/player');
    if (remote?.is_playing) {
      log('préchauffage : ignoré, Spotify joue sur un autre appareil');
      return;
    }
    if (!state.pending || turn !== playTurn) return;
    warm.active = true;
    peek.active = true;
    mix.muted = true;
    sendGain();
    await resumePending(startPlay);
    await waitForState((sdkState) => !sdkState.paused && playsTrack(sdkState, uri), WARM_PLAY_MS);
    if (turn !== playTurn) return;
    if (!warm.wanted) {
      await pauseFirmly((sdkState) => sdkState.paused);
      if (turn !== playTurn) return;
      await sdkPlayer.seek(position);
      // Lecture demandée pendant la remise en pause : elle repart aussitôt.
      if (warm.wanted && turn === playTurn) await sdkPlayer.resume();
    }
    log(`préchauffage : titre prêt en ${Math.round(performance.now() - started)} ms`);
  } catch (error) {
    failed = true;
    log(`préchauffage : abandonné (${error.status ?? error.message})`);
  } finally {
    if (warm.active && turn === playTurn) {
      const { wanted } = warm;
      endWarm();
      if (lastSdk) applySdkState(lastSdk);
      notify();
      if (failed && wanted) startPending().catch((error) => log(`reprise refusée (${error.status ?? error.message})`));
    }
  }
}

const setShuffleQuietly = (enabled) => within(put('/v1/me/player/shuffle', { query: { state: enabled, device_id: requireDevice() } }));

// Lecture éclair : lance un contexte que l'API refuse de lister, son coupé, le temps de lire sa file, puis remet la lecture d'avant.
// Renvoie les premiers titres du contexte et son nom s'il est connu du lecteur.
function contextName() {
  const name = lastSdk?.context?.metadata?.context_description ?? lastSdk?.context?.metadata?.name;
  return typeof name === 'string' && name ? name : null;
}

// File du contexte déjà en lecture, sans rien interrompre. Null s'il ne joue pas ici, ou en aléatoire (l'ordre serait faux).
export async function readContextQueue(contextUri) {
  if (peek.active || lastSdk?.context?.uri !== contextUri || lastSdk.shuffle) return null;
  return { tracks: await readQueue(), name: contextName() };
}

export async function peekContext(contextUri) {
  if (peek.active) throw peekError(PEEK_BUSY);
  requireDevice();
  activateIfNeeded();
  const playing = await readContextQueue(contextUri);
  if (playing) return playing;
  if (!lastSdk) {
    const remote = await within(get('/v1/me/player'));
    if (remote?.is_playing && remote.device?.id !== state.deviceId) throw peekError(PEEK_REMOTE);
  }
  state.position = mediaPosition();
  peek.active = true;
  peek.overridden = false;
  let before = null;
  let launched = false;
  const started = performance.now();
  try {
    before = await snapshotPlayback();
    mix.muted = true;
    sendGain();
    if (before?.shuffle) await setShuffleQuietly(false);
    await within(sendPlay({ context_uri: contextUri }));
    launched = true;
    await waitForState((sdkState) => sdkState.context?.uri === contextUri && Boolean(currentOf(sdkState)));
    const name = contextName();
    return { tracks: await readQueue(before?.trackUri), name };
  } finally {
    try {
      if (launched) await restorePlayback(before);
      if (before?.shuffle && !peek.overridden) await setShuffleQuietly(true);
    } catch (error) {
      log(`lecture éclair : restauration incomplète (${error.status ?? error.message})`);
    }
    log(`lecture éclair : ${Math.round(performance.now() - started)} ms`);
    peek.active = false;
    mix.muted = false;
    sendGain();
    if (launched && !before && !peek.overridden) peek.ghostUri = contextUri;
    else if (launched) applySdkState(lastSdk);
  }
}

// Reprend le titre de la dernière session dans son contexte, à sa position ; le titre seul si le contexte est refusé.
async function resumePending(launch = play) {
  const { track, context, position } = state;
  const positionMs = Math.round(position);
  if (context) {
    try {
      await launch({ contextUri: context.uri, offsetUri: track.uri, positionMs });
      log('reprise : dans sa playlist');
      return;
    } catch (error) {
      if (!CONTEXT_REFUSED.includes(error.status)) throw error;
      log(`reprise : contexte refusé (${error.status})`);
    }
  }
  const offsetUri = playedUris?.find((uri) => uri === track.uri || uri === track.linkedUri) ?? null;
  const uris = offsetUri ? playedUris : [track.uri];
  await launch({ uris, offsetUri: offsetUri ?? track.uri, positionMs, source: offsetUri ? playedSource : null });
  log(`reprise : ${offsetUri ? `dans sa liste de ${uris.length} titres` : 'titre seul, aucune liste gardée'}`);
}

const START_CONFIRM_MS = 4000;
const isPlaying = (sdkState) => !sdkState.paused;

// Spotify accepte parfois la lecture sans que le lecteur tout juste rechargé démarre : il est alors relancé sur place.
async function confirmStart() {
  if (state.backup || state.remote || !sdkPlayer) return;
  try {
    await waitForState(isPlaying, START_CONFIRM_MS);
  } catch {
    log('reprise : acceptée mais muette, lecteur relancé');
    sdkPlayer.activateElement();
    await sdkPlayer.resume();
    await waitForState(isPlaying, START_CONFIRM_MS).catch(() => log('reprise : le lecteur ne démarre pas'));
  }
}

let starting = null;
function startPending() {
  starting ??= (async () => {
    const asked = performance.now();
    state.starting = true;
    notify();
    try {
      if (await playingElsewhere()) return;
      await resumePending();
      await confirmStart();
      log(`reprise : ${Math.round(performance.now() - asked)} ms entre la demande et la lecture`);
    } finally {
      starting = null;
      state.starting = false;
      notify();
    }
  })();
  return starting;
}

// Suivant ou précédent sur le titre repris de la dernière session : la lecture repart dans sa playlist, puis saute.
async function skipPending(skip) {
  await startPending();
  if (state.remote) return;
  const deadline = performance.now() + RESUME_SKIP_TIMEOUT_MS;
  while (state.pending && performance.now() < deadline) await sleep(RECONNECT_POLL_MS);
  if (!state.pending) await skip();
}

// Comme une platine : à la pause le disque freine avant de s'arrêter, à la reprise il repart de l'arrêt.
// Le titre change pendant que le son est à l'arrêt ; la platine ne repart que lorsque le nouveau titre joue vraiment.
async function changeRecord(change) {
  send('fx_cut');
  const before = currentOf(lastSdk)?.uri ?? null;
  const spinning = vinylSpins() && !transitionMode() && sdkPlayer && lastSdk && !lastSdk.paused && !peek.active && !state.pending && before;
  if (!spinning) return change();
  const turn = ++spinTurn;
  const stale = lastSdk;
  // Position de l'ancien titre : celle de l'app vaut déjà zéro, le nouveau titre étant annoncé d'avance.
  const from = lastSdk.position + (performance.now() - lastSdkAt) * effectiveRate();
  const restarting = from < RECORD_RESTART_MS && state.track?.uri === before;
  // « Précédent » ou un clic sur le titre en cours le reprend au début : même titre, mais position revenue en arrière.
  const arrived = (sdkState) => sdkState !== stale && !sdkState.paused && Boolean(currentOf(sdkState)?.uri)
    && (currentOf(sdkState).uri !== before || sdkState.position < from - RECORD_RESTART_MS / 2);
  // Le disque freine pendant que la demande part : le titre choisi n'attend pas la fin du freinage.
  const braking = spinVinyl(false, RECORD_BRAKE_SECONDS).catch(() => null);
  try {
    await change();
    // Même titre relancé ou lecteur lent : la platine repart quand même au bout du délai.
    await waitForState(arrived, restarting ? RECORD_RESTART_WAIT_MS : RECORD_WAIT_MS).catch(() => null);
  } finally {
    await braking;
    if (turn === spinTurn) spinVinyl(true, RECORD_START_SECONDS);
  }
}

async function spinThenToggle(pausing) {
  const turn = ++spinTurn;
  if (!pausing) {
    spinVinyl(true, VINYL_START_SECONDS);
    await sdkPlayer.resume();
    return;
  }
  await spinVinyl(false, VINYL_BRAKE_SECONDS);
  // Relancé pendant le freinage : on ne coupe plus.
  if (turn !== spinTurn) return;
  await sdkPlayer.pause();
}

let toggledAt = -Infinity;

// Lecture ou pause venues du système (touches média, AirPods) et relayées par le cadre du lecteur.
window.addEventListener('message', (event) => {
  const action = event.data?.type === 'spotirust:remote' ? event.data.action : null;
  if (action === 'next' || action === 'previous') {
    (action === 'next' ? next() : previous()).catch((error) => log(`commande système refusée (${error.name})`));
    return;
  }
  if (action !== 'play' && action !== 'pause') return;
  const sinceToggle = performance.now() - toggledAt;
  if ((action === 'pause') === state.paused && (sinceToggle < REMOTE_REPEAT_MS[0] || sinceToggle > REMOTE_REPEAT_MS[1])) return;
  toggle().catch((error) => log(`commande système refusée (${error.name})`));
});

export async function toggle() {
  // Lecture demandée pendant le préchauffage : il se termine sans remettre en pause.
  if (warm.active) {
    warm.wanted = true;
    state.starting = true;
    notify();
    return;
  }
  if (starting) return;
  if (peek.active) return;
  if (state.remote) {
    await remoteToggle();
    return;
  }
  if (backupHolds()) {
    claimBackup();
    await fallbackCall('toggle');
    return;
  }
  activateIfNeeded();
  if (mix.stage) cancelFade();
  if (state.pending && state.track) {
    await startPending();
    return;
  }
  if (!sdkPlayer) return;
  toggledAt = performance.now();
  // Le bouton bascule sans attendre le lecteur, qui confirme ou corrige par son prochain état.
  if (lastSdk) {
    state.position = mediaPosition();
    lastSync = performance.now();
    state.paused = !state.paused;
    notify();
  }
  if (lastSdk && vinylSpins()) {
    await spinThenToggle(state.paused);
    return;
  }
  await sdkPlayer.togglePlay();
}

// Le karaoké change le retard du son : la lecture s'arrête le temps du changement, puis repart de ce qui a été entendu.
// `change` rend le temps à rejouer, en millisecondes, que le changement a fait sauter.
export async function holdPlayback(change) {
  const playing = sdkPlayer && lastSdk && !state.paused && !peek.active && !warm.active && !state.pending;
  if (!playing) {
    await change(null);
    return;
  }
  if (mix.stage) cancelFade();
  state.position = mediaPosition();
  lastSync = performance.now();
  state.paused = true;
  notify();
  const pausedAt = performance.now();
  await sdkPlayer.pause();
  const rewind = await change(pausedAt);
  if (Number.isFinite(rewind) && rewind > 0) {
    state.position = Math.max(0, state.position - rewind);
    await sdkPlayer.seek(Math.round(state.position));
  }
  lastSync = performance.now();
  state.paused = false;
  notify();
  await sdkPlayer.resume();
}

let wentBackAt = -Infinity;
let playAskedAt = null;

export function wentBack() {
  return trail.back;
}

export async function next() {
  if (warm.active) await warm.done;
  if (peek.active) return;
  if (backupHolds()) {
    claimBackup();
    await fallbackCall('next');
    return;
  }
  if (state.remote) {
    await remoteCommand(() => post('/v1/me/player/next'));
    return;
  }
  wentBackAt = -Infinity;
  mix.skipRequested = true;
  if (!sdkPlayer) return;
  if (!state.pending && state.nextTrack && lastSdk) {
    skipClock = { from: currentOf(lastSdk)?.uri ?? null, at: performance.now() };
    announce(state.nextTrack);
  }
  if (state.pending && state.track) await skipPending(() => sdkPlayer.nextTrack());
  else await changeRecord(() => sdkPlayer.nextTrack());
}

let previousInterceptor = null;

// Un module peut prendre la main sur « précédent » : il renvoie vrai quand il s'en est chargé.
export function interceptPrevious(handler) {
  previousInterceptor = handler;
}

export async function previous() {
  if (warm.active) await warm.done;
  if (peek.active) return;
  // Après 20 s, le premier appui reprend le titre. Un second appui remonte dans la file.
  if (state.track && !state.pending && currentPosition() >= PREVIOUS_RESTART_MS && (!state.backup || typeof fallback?.seek === 'function')) {
    return seek(0);
  }
  if (backupHolds()) {
    claimBackup();
    await fallbackCall('previous');
    return;
  }
  if (state.remote) {
    await remoteCommand(() => post('/v1/me/player/previous'));
    return;
  }
  if (previousInterceptor && !state.pending) {
    try {
      if (await previousInterceptor()) return;
    } catch (error) {
      log(`précédent : reprise de la reco refusée (${error.status ?? error.name})`);
    }
  }
  wentBackAt = performance.now();
  mix.skipRequested = true;
  if (!sdkPlayer) return;
  if (state.pending && state.track) await skipPending(() => sdkPlayer.previousTrack());
  else await changeRecord(() => sdkPlayer.previousTrack());
}

export async function seek(milliseconds) {
  if (state.remote) {
    state.position = milliseconds;
    lastSync = performance.now();
    notify();
    await remoteCommand(() => put('/v1/me/player/seek', { query: { position_ms: Math.round(milliseconds) } }));
    return;
  }
  if (state.backup) {
    fallbackCall('seek', milliseconds);
    return;
  }
  if (!sdkPlayer || peek.active) return;
  state.position = milliseconds;
  lastSync = performance.now();
  notify();
  if (mix.fade < 1 || mix.stage) cancelFade();
  if (state.pending) saveResume();
  else {
    send('fx_cut');
    await sdkPlayer.seek(milliseconds);
  }
}

export async function setVolume(volume) {
  if (state.remote) {
    remoteVolume(Math.min(1, Math.max(0, volume)));
    return;
  }
  state.volume = Math.min(1, Math.max(0, volume));
  localStorage.setItem(VOLUME_STORAGE_KEY, String(state.volume));
  notify();
  if (mix.fade < 1) cancelFade();
  syncBackupVolume();
  if (mix.muted) return;
  mix.sentGain = toGain(state.volume);
  if (sdkPlayer) await sdkVolume(mix.sentGain);
}

// L'affichage bascule tout de suite ; tant que Spotify n'a pas confirmé, son ancien état ne l'écrase pas.
async function setMode(key, value, send) {
  const before = state[key];
  held[key] = { value, until: performance.now() + MODE_HOLD_MS };
  state[key] = value;
  notify();
  try {
    await send();
  } catch (error) {
    held[key] = null;
    state[key] = before;
    notify();
    throw error;
  }
}

const settled = (key, reported) => {
  const hold = held[key];
  if (!hold) return reported;
  if (reported === hold.value || performance.now() > hold.until) {
    held[key] = null;
    return reported;
  }
  return hold.value;
};

export async function setShuffle(enabled) {
  if (!state.remote) requireDevice();
  rememberShuffle(state.context?.uri, enabled);
  state.shuffle = enabled;
  notify();
  const wanted = enabled && !state.context?.virtual;
  spotifyShufflePush = { key: shuffleKey(state.context?.uri), value: wanted, at: performance.now() };
  await sendSpotifyShuffle(wanted);
}

export const sendSpotifyShuffle = (enabled) => (state.remote
  ? put('/v1/me/player/shuffle', { query: { state: enabled } })
  : withDevice((device) => put('/v1/me/player/shuffle', { query: { state: enabled, device_id: device } })));

// Lancement depuis une page : l'aléatoire de cette source est retenu d'avance, avant que le lecteur ne la joue.
export function setShuffleFor(sourceUri, enabled) {
  rememberShuffle(sourceUri, enabled);
}

export async function cycleRepeat() {
  const mode = REPEAT_MODES[(REPEAT_MODES.indexOf(state.repeat) + 1) % REPEAT_MODES.length];
  if (state.remote) {
    await setMode('repeat', mode, () => put('/v1/me/player/repeat', { query: { state: mode } }));
    return;
  }
  requireDevice();
  await setMode('repeat', mode, () => withDevice((device) => put('/v1/me/player/repeat', { query: { state: mode, device_id: device } })));
}
