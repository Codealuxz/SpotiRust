import { log, request, send } from './bridge.js';
import { openDialog, closeMenus } from './menu.js';

const PREFS_KEY = 'spotirust.update';
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
// Le lancement n'attend pas ce contrôle : il part une fois l'app installée à l'écran.
const FIRST_CHECK_DELAY_MS = 20000;
const VERSION_PATTERN = /^\d+(\.\d+){0,3}$/;

function readPrefs() {
  try {
    const stored = JSON.parse(localStorage.getItem(PREFS_KEY)) ?? {};
    return { auto: stored.auto !== false, checkedAt: Number.isFinite(stored.checkedAt) ? stored.checkedAt : 0, skipped: VERSION_PATTERN.test(stored.skipped ?? '') ? stored.skipped : null };
  } catch {
    return { auto: true, checkedAt: 0, skipped: null };
  }
}

const prefs = readPrefs();
const savePrefs = () => localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));

export const autoUpdateEnabled = () => prefs.auto;

export function setAutoUpdate(enabled) {
  prefs.auto = Boolean(enabled);
  savePrefs();
}

export const openDownload = () => send('update_open');

// Interroge les publications du projet ; « null » quand le réseau ou GitHub ne répond pas.
export async function checkForUpdate() {
  const reply = await request('update_check');
  prefs.checkedAt = Date.now();
  savePrefs();
  if (reply?.status !== 'ok' || !VERSION_PATTERN.test(reply.latest ?? '')) {
    log('mise à jour : vérification impossible');
    return { current: typeof reply?.current === 'string' ? reply.current : null, latest: null, newer: false };
  }
  log(`mise à jour : version ${reply.current}, dernière publiée ${reply.latest}`);
  return { current: reply.current, latest: reply.latest, newer: reply.newer === true, auto: reply.auto === true };
}

// Télécharge et vérifie la nouvelle version ; l'app l'installe à sa fermeture.
async function prepareUpdate() {
  const reply = await request('update_download');
  if (reply?.status !== 'ready' || !VERSION_PATTERN.test(reply.version ?? '')) {
    log('mise à jour : téléchargement impossible');
    return null;
  }
  return reply.version;
}

let offered = null;

// Une seule fenêtre par version et par session : « Plus tard » laisse la mise à jour s'installer à la fermeture.
async function offer(latest, ready) {
  if (offered === latest || document.querySelector('dialog[open]')) return;
  offered = latest;
  closeMenus({ refocus: false });
  const accepted = await openDialog(ready
    ? { title: `SpotiRust ${latest} est prête`, message: 'La mise à jour est téléchargée et vérifiée. Redémarre pour l’installer maintenant, sinon elle s’installera quand tu fermeras l’app.', confirmLabel: 'Redémarrer', cancelLabel: 'Plus tard' }
    : { title: `SpotiRust ${latest} est disponible`, message: 'Cette version de l’app ne peut pas se mettre à jour toute seule : la page de téléchargement s’ouvre dans ton navigateur.', confirmLabel: 'Télécharger', cancelLabel: 'Plus tard' });
  if (!accepted) return;
  if (ready) send('update_restart');
  else openDownload();
}

// Depuis les réglages : télécharge si besoin, puis redémarre sur la nouvelle version.
export async function installUpdate() {
  const ready = await prepareUpdate();
  if (ready) send('update_restart');
  else openDownload();
}

async function lookForUpdate() {
  const found = await checkForUpdate();
  if (!found.newer || found.latest === prefs.skipped) return;
  const ready = found.auto ? await prepareUpdate() : null;
  await offer(found.latest, ready === found.latest);
}

export function initUpdates() {
  const run = () => {
    if (prefs.auto) lookForUpdate().catch((error) => log(`mise à jour : ${error.message}`));
  };
  setTimeout(run, FIRST_CHECK_DELAY_MS);
  setInterval(run, CHECK_EVERY_MS);
}
