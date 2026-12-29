import { log, request } from './bridge.js';
import * as player from './player.js';
import { openDialog } from './menu.js';

// Pause quand une autre app joue du son (vidéo, message vocal…), reprise quand elle s'est tue.
// Seule une pause posée ici est reprise : une pause faite à la main reste une pause.
// « -2 » : l'ancien réglage a pu être coupé par une fenêtre ouverte à tort, il n'est pas repris.
const STORAGE_KEY = 'spotirust-media-pause-2';
const POLL_MS = 1000;
// Relevés silencieux de suite avant la reprise : un blanc dans une vidéo ne relance pas la musique.
const QUIET_CHECKS = 2;
// Relancer aussitôt après la pause automatique : la désactivation est proposée.
const QUICK_RESUME_MS = 5000;
const RESUME_CONFIRM_MS = 1000;

// Seules les apps qui lisent des vidéos ou des audios comptent : un appel ou un salon vocal (Discord, Zoom,
// mode vocal d'un assistant) ne coupe jamais la musique. Mac : début de l'identifiant ; Windows : nom du programme.
const MEDIA_BUNDLES = [
  'com.apple.WebKit.', 'com.apple.Safari', 'com.google.Chrome', 'org.mozilla.', 'company.thebrowser.',
  'com.microsoft.edgemac', 'com.brave.Browser', 'com.operasoftware.', 'com.vivaldi.', 'app.zen-browser.',
  'com.apple.QuickTimePlayerX', 'org.videolan.vlc', 'com.colliderli.iina', 'com.apple.TV', 'com.apple.Music',
  'com.apple.podcasts', 'com.apple.Photos', 'com.apple.quicklook', 'com.apple.iChat', 'com.apple.MobileSMS',
  'net.whatsapp.WhatsApp', 'desktop.WhatsApp', 'ru.keepcoder.Telegram', 'org.telegram.', 'org.whispersystems.signal',
];
const MEDIA_PROGRAMS = new Set([
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe', 'arc.exe', 'zen.exe',
  'vlc.exe', 'wmplayer.exe', 'video.ui.exe', 'microsoft.media.player.exe', 'mpc-hc64.exe', 'mpc-be64.exe', 'potplayermini64.exe',
  'whatsapp.exe', 'telegram.exe', 'signal.exe',
]);
// Mode vocal d'un assistant : la musique se coupe tant que son micro écoute (Mac seulement).
const VOICE_BUNDLES = ['com.openai.chat', 'com.anthropic.claudefordesktop'];
const isVoiceApp = (name) => VOICE_BUNDLES.some((prefix) => name.startsWith(prefix));
const isMediaApp = (name) => MEDIA_BUNDLES.some((prefix) => name.startsWith(prefix)) || MEDIA_PROGRAMS.has(name.toLowerCase());

let enabled = localStorage.getItem(STORAGE_KEY) !== '0';
let timer = null;
let checking = false;
let pausedHere = false;
let pausedAt = 0;
// Relancé à la main pendant que l'autre son joue : pas de nouvelle pause avant qu'il se soit tu.
let overridden = false;
let quiet = 0;
let asking = false;
let wasPaused = null;
let resumeTimer = null;

// Seuls les sons qui démarrent pendant la lecture comptent : certaines apps (Parsec, un appel en cours)
// gardent leur sortie ouverte en silence, elles ne doivent pas bloquer la musique.
let previous = null;
let candidates = new Set();
let triggers = new Set();

function resetTracking() {
  previous = null;
  candidates = new Set();
  quiet = 0;
}

export const mediaPauseEnabled = () => enabled;

export function setMediaPause(on) {
  enabled = on;
  localStorage.setItem(STORAGE_KEY, on ? '1' : '0');
  pausedHere = false;
  overridden = false;
  triggers = new Set();
  resetTracking();
  schedule();
  log(`pause pendant un autre son : ${on ? 'activée' : 'coupée'}`);
}

async function check() {
  const { paused, track, remote } = player.getState();
  if (checking || !enabled || !track || remote) return;
  if (paused && !pausedHere) {
    resetTracking();
    return;
  }
  checking = true;
  try {
    const found = await request('other_audio');
    if (!Array.isArray(found)) {
      log('pause pendant un autre son : indisponible sur ce système');
      clearInterval(timer);
      timer = null;
      return;
    }
    const entries = found.filter((entry) => Array.isArray(entry) && typeof entry[1] === 'string');
    const current = new Map(entries.filter(([, name, playing]) => playing && isMediaApp(name)).map(([pid, name]) => [pid, name]));
    // L'assistant écoute dès que son micro tourne : pas besoin d'attendre qu'il démarre pendant la lecture.
    const listening = new Map(entries.filter(([, name, , recording]) => recording && isVoiceApp(name)).map(([pid, name]) => [pid, name]));
    const started = previous ? [...current.keys()].filter((pid) => !previous.has(pid)) : [];
    previous = new Set(current.keys());

    if (pausedHere || overridden) {
      const stillPlaying = [...triggers].some((pid) => current.has(pid) || listening.has(pid));
      quiet = stillPlaying ? 0 : quiet + 1;
      if (quiet < QUIET_CHECKS) return;
      triggers = new Set();
      overridden = false;
      if (!pausedHere) return;
      pausedHere = false;
      if (player.getState().paused && player.getState().track) {
        log('autre son terminé : reprise de la lecture');
        await player.toggle();
      }
      return;
    }

    // Un son tout juste démarré doit tenir un relevé de plus : une notification ne coupe pas la musique.
    const confirmed = [...candidates].filter((pid) => current.has(pid)).concat([...listening.keys()]);
    candidates = new Set(started);
    if (confirmed.length === 0 || player.getState().paused) return;
    triggers = new Set(confirmed);
    candidates = new Set();
    quiet = 0;
    pausedHere = true;
    pausedAt = Date.now();
    log(`autre son en cours (${confirmed.map((pid) => current.get(pid) ?? listening.get(pid)).join(', ')}) : lecture en pause`);
    await player.toggle();
  } catch (error) {
    log(`pause pendant un autre son : ${error.message}`);
  } finally {
    checking = false;
  }
}

// La pause s'affiche avant que le lecteur l'applique : un état en retard peut encore annoncer la lecture.
// Seule une lecture qui tient compte comme une relance à la main.
function onPlayer({ paused }) {
  if (pausedHere && wasPaused === true && !paused) {
    const quick = Date.now() - pausedAt <= QUICK_RESUME_MS;
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => confirmResume(quick), RESUME_CONFIRM_MS);
  }
  wasPaused = paused;
}

function confirmResume(quick) {
  if (!pausedHere || player.getState().paused) return;
  pausedHere = false;
  overridden = true;
  if (quick) offerDisable();
}

async function offerDisable() {
  if (asking) return;
  asking = true;
  try {
    const answer = await openDialog({
      title: 'Désactiver la pause pendant un autre son ?',
      message: 'La musique s’est mise en pause parce qu’une vidéo ou un audio joue ailleurs, et tu l’as relancée aussitôt. Tu peux couper cette pause automatique ; elle se réactive dans Réglages, Lecture.',
      confirmLabel: 'Désactiver',
      cancelLabel: 'Garder',
      focusCancel: true,
    });
    if (answer) setMediaPause(false);
  } finally {
    asking = false;
  }
}

function schedule() {
  clearInterval(timer);
  timer = enabled ? setInterval(check, POLL_MS) : null;
}

export function initMediaPause() {
  player.subscribe(onPlayer);
  schedule();
}
