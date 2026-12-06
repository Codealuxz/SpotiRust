import { log, request } from './bridge.js';
import { currentEqCurve, setEqCurve, subscribe } from './fx.js';

// Égaliseur par sortie audio : la courbe réglée pendant qu'une sortie joue est gardée pour elle,
// et revient dès que cette sortie redevient celle du système.
const STORAGE_KEY = 'spotirust-output-eq';
const POLL_MS = 2000;
const SAVE_DELAY_MS = 400;
const MAX_OUTPUTS = 40;

const listeners = new Set();
let saved = load();
let currentUid = null;
let outputs = [];
let pollTimer = null;
let saveTimer = null;
let polling = false;

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (!raw || typeof raw !== 'object') return { enabled: false, curves: {} };
    const curves = Object.fromEntries(Object.entries(raw.curves ?? {})
      .filter(([uid, entry]) => uid && Array.isArray(entry?.curve) && typeof entry.name === 'string')
      .slice(-MAX_OUTPUTS));
    return { enabled: raw.enabled === true, curves };
  } catch (error) {
    log(`égaliseur par sortie illisible (${error.name})`);
    return { enabled: false, curves: {} };
  }
}

function store() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  for (const listener of listeners) listener();
}

export const outputEqEnabled = () => saved.enabled;
export const knownOutputs = () => outputs;
export const outputCurve = (uid) => saved.curves[uid]?.curve ?? null;

export function onOutputEq(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function remember(uid) {
  // La sortie peut déjà avoir disparu (casque débranché) : son nom enregistré suffit.
  const name = outputs.find((entry) => entry.uid === uid)?.name ?? saved.curves[uid]?.name;
  if (!uid || !name) return;
  const curve = currentEqCurve();
  if (JSON.stringify(saved.curves[uid]?.curve) === JSON.stringify(curve)) return;
  saved.curves[uid] = { name, curve };
  store();
}

// Une courbe choisie pour une sortie qui ne joue pas est gardée sans toucher au son.
export function setOutputCurve(uid, curve) {
  const output = outputs.find((entry) => entry.uid === uid);
  if (!output) return;
  if (curve === null) delete saved.curves[uid];
  else saved.curves[uid] = { name: output.name, curve };
  store();
  if (saved.enabled && uid === currentUid && curve !== null) setEqCurve(curve);
}

async function check() {
  if (polling) return;
  polling = true;
  try {
    const found = await request('audio_outputs');
    outputs = Array.isArray(found) ? found.filter((output) => output?.uid && output.name) : [];
    const current = outputs.find((output) => output.current)?.uid ?? null;
    if (current && current !== currentUid) {
      // Un réglage fait juste avant le changement revient encore à l'ancienne sortie.
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
        remember(currentUid);
      }
      const changed = currentUid !== null;
      currentUid = current;
      const curve = outputCurve(current);
      // Sortie encore jamais réglée : elle part de la courbe en cours, qui devient la sienne.
      if (curve) {
        setEqCurve(curve);
        if (changed) log('égaliseur : courbe de la sortie rappelée');
      } else {
        remember(current);
      }
    }
    for (const listener of listeners) listener();
  } catch (error) {
    log(`égaliseur par sortie : ${error.message}`);
  } finally {
    polling = false;
  }
}

function schedule() {
  clearInterval(pollTimer);
  pollTimer = null;
  if (!saved.enabled) return;
  check();
  pollTimer = setInterval(check, POLL_MS);
}

export function setOutputEq(on) {
  saved.enabled = on;
  currentUid = null;
  store();
  schedule();
  log(`égaliseur par sortie : ${on ? 'activé' : 'coupé'}`);
}

// À appeler juste après un changement de sortie fait dans l'app : pas besoin d'attendre le prochain relevé.
export function outputChanged() {
  if (saved.enabled) check();
}

export function refreshOutputs() {
  return check();
}

export function initOutputEq() {
  subscribe(() => {
    if (!saved.enabled || !currentUid) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      remember(currentUid);
    }, SAVE_DELAY_MS);
  });
  schedule();
}
