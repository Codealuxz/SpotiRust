import { send } from './bridge.js';
import { IS_MAC } from './platform.js';
import { setMusicHaptics } from './fx.js';

// Retour haptique du trackpad Force Touch : une légère secousse sous le doigt quand on presse un bouton ou qu'on glisse un curseur.
const STORAGE_KEY = 'spotirust.haptics';
export const HAPTIC_STRENGTHS = [
  { id: 'light', label: 'Léger' },
  { id: 'medium', label: 'Normal' },
  { id: 'strong', label: 'Marqué' },
];
export const MUSIC_DETAILS = [
  { id: 'full', label: 'Tout' },
  { id: 'beat', label: 'Rythme seul' },
];
export const MUSIC_DELAY = { min: 0, max: 400, neutral: 0, step: 10 };
export const MUSIC_POWER = { min: 0.2, max: 2, neutral: 1, step: 0.05 };
const DEFAULTS = { enabled: true, sliders: true, strength: 'medium', music: false, musicDetail: 'full', musicDelay: MUSIC_DELAY.neutral, musicPower: MUSIC_POWER.neutral };
const PRESSABLE = 'button, [role="button"], [role="switch"], [role="tab"], [role="menuitem"], a[href]';
const SLIDER = '.scale, [role="slider"], input[type="range"]';
const MIN_GAP_MS = 16;
const SLIDER_STEP_PX = 8;
const SLIDER_STRENGTH = 'light';

let prefs = null;
let lastPulse = 0;
let drag = null;
let started = false;

function sanitize(raw) {
  const stored = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: typeof stored.enabled === 'boolean' ? stored.enabled : DEFAULTS.enabled,
    sliders: typeof stored.sliders === 'boolean' ? stored.sliders : DEFAULTS.sliders,
    music: typeof stored.music === 'boolean' ? stored.music : DEFAULTS.music,
    musicDetail: MUSIC_DETAILS.some((entry) => entry.id === stored.musicDetail) ? stored.musicDetail : DEFAULTS.musicDetail,
    musicDelay: Number.isFinite(stored.musicDelay) ? Math.min(MUSIC_DELAY.max, Math.max(MUSIC_DELAY.min, Math.round(stored.musicDelay))) : DEFAULTS.musicDelay,
    musicPower: Number.isFinite(stored.musicPower) ? Math.min(MUSIC_POWER.max, Math.max(MUSIC_POWER.min, stored.musicPower)) : DEFAULTS.musicPower,
    strength: HAPTIC_STRENGTHS.some((entry) => entry.id === stored.strength) ? stored.strength : DEFAULTS.strength,
  };
}

export function readHapticPrefs() {
  if (prefs) return prefs;
  try {
    prefs = sanitize(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    prefs = { ...DEFAULTS };
  }
  return prefs;
}

export function writeHapticPrefs(patch) {
  prefs = sanitize({ ...readHapticPrefs(), ...patch });
  localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  pushMusic();
  return prefs;
}

function pushMusic() {
  const current = readHapticPrefs();
  setMusicHaptics({ on: IS_MAC && current.music, full: current.musicDetail === 'full', delay: current.musicDelay, power: current.musicPower });
}

function pulse(kind) {
  const now = performance.now();
  if (now - lastPulse < MIN_GAP_MS) return;
  lastPulse = now;
  send('haptic', { kind });
}

// Le bouton « Tester » des réglages : il passe outre l'interrupteur, pour sentir la force choisie.
export const previewHaptic = () => pulse(readHapticPrefs().strength);

function onPointerDown(event) {
  const current = readHapticPrefs();
  if (!current.enabled || event.button !== 0) return;
  const slider = event.target.closest?.(SLIDER);
  if (slider) {
    if (current.sliders) drag = { x: event.clientX, y: event.clientY };
    return;
  }
  const control = event.target.closest?.(PRESSABLE);
  if (control && control.getAttribute('aria-disabled') !== 'true' && !control.disabled) pulse(current.strength);
}

function onPointerMove(event) {
  if (!drag) return;
  if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < SLIDER_STEP_PX) return;
  drag = { x: event.clientX, y: event.clientY };
  pulse(SLIDER_STRENGTH);
}

function endDrag() {
  drag = null;
}

export function initHaptics() {
  if (started || !IS_MAC) return;
  started = true;
  pushMusic();
  document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
  document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  document.addEventListener('pointerup', endDrag, { capture: true, passive: true });
  document.addEventListener('pointercancel', endDrag, { capture: true, passive: true });
}
