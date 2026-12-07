import { log, request, send } from './bridge.js';
import { el } from './dom.js';
import { icon } from './icons.js';

const PREFS_KEY = 'spotirust.update';
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
// Le lancement n'attend pas ce contrôle : il part une fois l'app installée à l'écran.
const FIRST_CHECK_DELAY_MS = 20000;
const BANNER_LEAVE_MS = 260;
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

// ready : la version est déjà téléchargée, elle s'installera à la fermeture ; sinon on propose la page de téléchargement.
function showBanner(latest, ready = false) {
  document.querySelector('.update-banner')?.remove();
  const leave = () => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), BANNER_LEAVE_MS);
  };
  const action = ready
    ? el('button', { class: 'update-banner-get', text: 'Redémarrer', attrs: { type: 'button' }, on: { click: () => send('update_restart') } })
    : el('button', { class: 'update-banner-get', text: 'Télécharger', attrs: { type: 'button' }, on: { click: () => { openDownload(); leave(); } } });
  const text = ready ? `SpotiRust ${latest} est prête, elle s’installe à la fermeture` : `SpotiRust ${latest} est disponible`;
  const node = el('div', { class: 'update-banner', attrs: { role: 'status' } }, [
    icon('download', 16),
    el('span', { class: 'update-banner-text', text }),
    action,
    el('button', { class: 'update-banner-close', attrs: { type: 'button', title: 'Ignorer cette version', 'aria-label': 'Ignorer cette version' }, on: { click: () => { prefs.skipped = latest; savePrefs(); leave(); } } }, [icon('close', 14)]),
  ]);
  document.body.append(node);
}

export function initUpdates() {
  if (!prefs.auto || Date.now() - prefs.checkedAt < CHECK_EVERY_MS) return;
  setTimeout(async () => {
    const found = await checkForUpdate();
    if (!found.newer || found.latest === prefs.skipped) return;
    const ready = found.auto ? await prepareUpdate() : null;
    showBanner(found.latest, ready === found.latest);
  }, FIRST_CHECK_DELAY_MS);
}
