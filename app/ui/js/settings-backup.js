import { log, request } from './bridge.js';
import { el } from './dom.js';

// Sauvegarde des réglages pour passer d'un ordinateur à l'autre. Seules les clés de cette liste partent :
// ni jeton, ni compte ListenBrainz, ni cache, ni historique d'écoute.
const KEYS = [
  'spotirust.fx', 'spotirust.fx-quick', 'spotirust.mixes', 'spotirust.eq-presets', 'spotirust.mix', 'spotirust.mix.fade',
  'spotirust.crossfade', 'spotirust.crossfade.length', 'spotirust-output-eq', 'spotirust-output-pause-2', 'spotirust-media-pause-2',
  'spotirust-smart-shuffle', 'spotirust.theme', 'spotirust.stage', 'spotirust.toast', 'spotirust.haptics', 'spotirust.shortcuts',
  'spotirust.desk', 'spotirust.sidepanel', 'spotirust.thumbStyles', 'spotirust.playlistSort', 'spotirust.folders',
  'spotirust.sidebarPins', 'spotirust.sidebarOrder', 'spotirust.likedPin', 'spotirust.pinned', 'spotirust-excluded',
  'spotirust-archives', 'spotirust.rewind', 'spotirust.hdCovers',
];
const FORMAT = 'spotirust-settings';
const VERSION = 1;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_VALUE = 512 * 1024;

export async function exportSettings() {
  const values = Object.fromEntries(KEYS.map((key) => [key, localStorage.getItem(key)]).filter(([, value]) => value !== null));
  const content = JSON.stringify({ format: FORMAT, version: VERSION, savedAt: new Date().toISOString(), values }, null, 2);
  const reply = await request('export', { name: 'Réglages SpotiRust', extension: 'json', content });
  if (!reply?.file) throw new Error(reply?.error ?? 'Écriture du fichier refusée.');
  return { file: reply.file, count: Object.keys(values).length };
}

function chooseFile() {
  return new Promise((resolve) => {
    const input = el('input', { attrs: { type: 'file', accept: '.json,application/json', hidden: true } });
    input.addEventListener('change', () => {
      resolve(input.files?.[0] ?? null);
      input.remove();
    });
    input.addEventListener('cancel', () => {
      resolve(null);
      input.remove();
    });
    document.body.append(input);
    input.click();
  });
}

// Le fichier peut venir de n'importe où : seules les clés connues, en texte et de taille raisonnable, sont reprises.
// Chaque module relit et valide ses propres réglages au redémarrage de l'interface.
export async function importSettings() {
  const file = await chooseFile();
  if (!file) return null;
  if (file.size > MAX_BYTES) throw new Error('Fichier trop lourd pour une sauvegarde de réglages.');
  let parsed;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    throw new Error('Ce fichier n’est pas une sauvegarde SpotiRust.');
  }
  if (parsed?.format !== FORMAT || typeof parsed.values !== 'object' || parsed.values === null) throw new Error('Ce fichier n’est pas une sauvegarde SpotiRust.');
  if (Number(parsed.version) > VERSION) throw new Error('Sauvegarde faite par une version plus récente de SpotiRust.');
  const accepted = KEYS.filter((key) => typeof parsed.values[key] === 'string' && parsed.values[key].length <= MAX_VALUE);
  for (const key of accepted) localStorage.setItem(key, parsed.values[key]);
  log(`réglages importés : ${accepted.length} clés`);
  return accepted.length;
}
