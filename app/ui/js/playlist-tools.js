// Export d'une playlist en CSV, et versions gardées sur le disque avant chaque modification pour pouvoir revenir en arrière.
import { get, put, post } from './api.js';
import { request, send, log } from './bridge.js';
import { artistNames, formatDuration } from './dom.js';

const PAGE = 50;
const READ_MAX = 2000;
const WRITE_BATCH = 100;
const VERSIONS_KEPT = 10;
// Une série de modifications rapprochées ne garde que l'état d'avant la première.
const SNAPSHOT_GAP_MS = 10 * 60 * 1000;
const ITEM_FIELDS = 'total,next,items(added_at,item(uri,name,duration_ms,artists(name),album(name,release_date)),track(uri,name,duration_ms,artists(name),album(name,release_date)))';
const URI_PATTERN = /^spotify:(track|episode):[0-9A-Za-z]{22}$/;
const ID_PATTERN = /^[0-9A-Za-z]{22}$/;
const DATE_FORMAT = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

const storeKey = (id) => `versions-${id}`;
const lastTaken = new Map();

export async function readItems(id, max = READ_MAX) {
  const entries = [];
  for (let offset = 0; offset < max; offset += PAGE) {
    const page = await get(`/v1/playlists/${id}/items`, { limit: PAGE, offset, fields: ITEM_FIELDS });
    for (const entry of page?.items ?? []) {
      const track = entry?.item ?? entry?.track;
      if (track && URI_PATTERN.test(track.uri ?? '')) entries.push({ track, addedAt: entry.added_at ?? null });
    }
    if (!page?.next) break;
  }
  return entries;
}

// Une cellule qui commence par = + - @ serait lue comme une formule par un tableur.
function cell(value) {
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n;]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export async function exportPlaylist(playlist) {
  const entries = await readItems(playlist.id);
  const rows = [['Titre', 'Artistes', 'Album', 'Sortie', 'Durée', 'Ajouté le', 'URI Spotify']];
  for (const { track, addedAt } of entries) {
    rows.push([track.name, artistNames(track.artists), track.album?.name, track.album?.release_date, formatDuration(track.duration_ms), addedAt?.slice(0, 10), track.uri]);
  }
  // Le BOM fait ouvrir les accents correctement par Excel.
  const content = `﻿${rows.map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`;
  const reply = await request('export', { name: playlist.name || 'Playlist', extension: 'csv', content });
  if (reply?.error) throw new Error(`Export impossible : ${reply.error}`);
  return { file: reply.file, count: entries.length };
}

const TRACK_URI_PATTERN = /spotify:track:([0-9A-Za-z]{22})/g;
const TRACK_LINK_PATTERN = /open\.spotify\.com\/(?:intl-[a-z]{2}\/)?track\/([0-9A-Za-z]{22})/g;
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;

// Titres d'un fichier exporté (ou de toute liste contenant des URI ou des liens Spotify), dans l'ordre, sans doublon.
export function tracksInText(text) {
  const found = [];
  for (const pattern of [TRACK_URI_PATTERN, TRACK_LINK_PATTERN]) {
    for (const match of String(text).matchAll(pattern)) found.push({ index: match.index, uri: `spotify:track:${match[1]}` });
  }
  return [...new Set(found.sort((first, second) => first.index - second.index).map((entry) => entry.uri))];
}

// Ajoute à la fin de la playlist les titres qu'elle n'a pas encore ; l'état d'avant est gardé comme version.
export async function importTracks(playlist, uris) {
  const present = new Set((await readItems(playlist.id)).map((entry) => entry.track.uri));
  const missing = uris.filter((uri) => !present.has(uri));
  if (missing.length === 0) return { added: 0, skipped: uris.length };
  await snapshotBefore(playlist.id, playlist.name ?? '');
  for (let start = 0; start < missing.length; start += WRITE_BATCH) {
    await post(`/v1/playlists/${playlist.id}/items`, { body: { uris: missing.slice(start, start + WRITE_BATCH) } });
  }
  return { added: missing.length, skipped: uris.length - missing.length };
}

export async function readVersions(id) {
  if (!ID_PATTERN.test(id ?? '')) return [];
  const stored = await request('store_get', { key: storeKey(id) });
  return Array.isArray(stored) ? stored.filter((version) => Array.isArray(version?.uris) && Number.isFinite(version.at)) : [];
}

async function saveVersion(id, version) {
  const versions = await readVersions(id);
  const last = versions[0];
  if (last && last.uris.length === version.uris.length && last.uris.every((uri, index) => uri === version.uris[index])) return;
  send('store_put', { key: storeKey(id), value: [version, ...versions].slice(0, VERSIONS_KEPT) });
}

// Appelée juste avant une modification ; un échec de lecture n'empêche jamais la modification.
export async function snapshotBefore(id, name = '') {
  if (!ID_PATTERN.test(id ?? '')) return;
  const now = Date.now();
  if (now - (lastTaken.get(id) ?? 0) < SNAPSHOT_GAP_MS) return;
  lastTaken.set(id, now);
  try {
    const entries = await readItems(id);
    await saveVersion(id, { at: now, name, uris: entries.map((entry) => entry.track.uri) });
  } catch (error) {
    lastTaken.delete(id);
    log(`versions : sauvegarde de la playlist impossible (${error.status ?? error.name})`);
  }
}

// Le premier lot remplace tout le contenu, les suivants s'ajoutent à la fin.
async function replaceItems(id, uris) {
  await put(`/v1/playlists/${id}/items`, { body: { uris: uris.slice(0, WRITE_BATCH) } });
  for (let start = WRITE_BATCH; start < uris.length; start += WRITE_BATCH) {
    await post(`/v1/playlists/${id}/items`, { body: { uris: uris.slice(start, start + WRITE_BATCH) } });
  }
}

export async function restoreVersion(playlist, version) {
  lastTaken.delete(playlist.id);
  // L'état actuel est gardé d'abord : une restauration se défait comme le reste.
  await snapshotBefore(playlist.id, playlist.name);
  await replaceItems(playlist.id, version.uris.filter((uri) => URI_PATTERN.test(uri)));
  lastTaken.set(playlist.id, Date.now());
}

export const versionLabel = (version) => `${DATE_FORMAT.format(new Date(version.at))} · ${version.uris.length} titres`;
