import { createServer } from 'node:http';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { WebSocketServer } from 'ws';
import { z } from 'zod';

const PORT = Number(process.env.PORT ?? 3000);
// L'app SpotiRust sert son interface sur cette origine locale : un site web quelconque ne peut pas s'en réclamer.
// L'app de bureau (page locale) et l'app iPhone (Capacitor). Seuls les navigateurs respectent l'origine : c'est un garde-fou contre les sites web, pas une authentification.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? 'http://127.0.0.1:8888,capacitor://localhost').split(',').map((origin) => origin.trim()).filter(Boolean);
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_ROOMS = 300;
const MAX_MEMBERS = 12;
const MAX_SOCKETS_PER_ADDRESS = 8;
const MAX_MESSAGE_BYTES = 24 * 1024;
const MAX_ACCOUNTS = 2000;
const MAX_ACCOUNT_SOCKETS = 10;
// Remplaçable pour les tests : le serveur demande à Spotify à quel compte appartient le jeton.
const SPOTIFY_ME = process.env.SPOTIFY_ME ?? 'https://api.spotify.com/v1/me';
const VERIFY_TIMEOUT_MS = 6000;
// Un jeton Spotify vit une heure : déjà vérifié, il n'est pas redemandé à Spotify à chaque reconnexion.
const VERIFIED_TTL_MS = 50 * 60 * 1000;
const MAX_VERIFIED = 5000;
const MAX_SHUFFLE_SOURCES = 300;
const SOURCE_KEY = /^[\w:.-]{1,96}$/;
const BURST = 30;
const REFILL_PER_SECOND = 6;
const HEARTBEAT_MS = 30000;
const ROOM_IDLE_MS = 6 * 60 * 60 * 1000;
const SWEEP_MS = 10 * 60 * 1000;
const SYNC_MS = 5000;
const MAX_POSITION_MS = 24 * 60 * 60 * 1000;
const DEVICE_ID = /^[\w-]{8,64}$/;
const CONNECT_ID = /^[\w-]{1,96}$/;
const MEDIA_URI = /^spotify:(track|episode):[A-Za-z0-9]{22}$/;

const text = (max) => z.string().trim().max(max).transform((value) => value.replace(/\p{C}/gu, ''));
const name = text(24).pipe(z.string().min(1));
const messages = z.discriminatedUnion('t', [
  z.object({ t: z.literal('create'), name }),
  z.object({ t: z.literal('join'), name, code: z.string().trim().toUpperCase().length(CODE_LENGTH) }),
  z.object({ t: z.literal('leave') }),
  z.object({ t: z.literal('open'), open: z.boolean() }),
  z.object({ t: z.literal('ping'), at: z.number().finite() }),
  z.object({ t: z.literal('account'), token: z.string().min(20).max(1024) }),
  z.object({
    t: z.literal('prefs'),
    prefs: z.object({
      fx: z.record(z.string().max(24), z.union([z.number().finite(), z.boolean()])).refine((value) => Object.keys(value).length <= 24),
      mix: z.boolean(),
      mixFade: z.string().max(8),
      crossfade: z.boolean(),
      crossfadeLength: z.string().max(8),
      smart: z.boolean(),
      shuffle: z.array(z.string().regex(SOURCE_KEY)).max(MAX_SHUFFLE_SOURCES),
    }),
  }),
  // Appareil SpotiRust du compte (ordinateur ou iPhone) et ce qu'il joue : les autres l'affichent dans leur liste d'appareils.
  z.object({
    t: z.literal('device'),
    id: z.string().regex(DEVICE_ID),
    name: text(48).pipe(z.string().min(1)),
    kind: z.enum(['computer', 'smartphone', 'tablet']),
    connectId: z.string().regex(CONNECT_ID).nullable(),
    track: z.object({
      uri: z.string().regex(MEDIA_URI).nullable(),
      name: text(200),
      artists: text(300),
      image: z.string().max(400).regex(/^https:\/\/[^\s"'<>]+$/).nullable(),
      duration: z.number().min(0).max(MAX_POSITION_MS),
    }).nullable(),
    paused: z.boolean(),
    position: z.number().min(0).max(MAX_POSITION_MS),
    rate: z.number().min(0.25).max(4),
  }),
  z.object({
    t: z.literal('state'),
    uri: z.string().regex(/^spotify:track:[A-Za-z0-9]{22}$/),
    position: z.number().min(0).max(MAX_POSITION_MS),
    paused: z.boolean(),
    rate: z.number().min(0.5).max(2),
    pitch: z.boolean(),
  }),
]);

const rooms = new Map();
// Appareils d'un même compte Spotify : ils partagent leurs réglages de lecture. La clé est une empreinte de
// l'identifiant du compte, jamais le jeton, qui ne sert qu'à prouver le compte et n'est pas gardé.
const accounts = new Map();
const perAddress = new Map();

function newCode() {
  for (;;) {
    const code = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
    if (!rooms.has(code)) return code;
  }
}

const send = (socket, payload) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(payload));
const fail = (socket, code) => send(socket, { t: 'error', code });

function roster(room) {
  return { host: room.host, open: room.open, members: [...room.members.values()].map((member) => ({ id: member.id, name: member.name })) };
}

function broadcast(room, payload, except = null) {
  for (const member of room.members.values()) if (member.socket !== except) send(member.socket, payload);
}

function enter(socket, room, memberName) {
  const member = { id: randomUUID().slice(0, 8), name: memberName, socket };
  room.members.set(member.id, member);
  room.touched = Date.now();
  socket.session = { room, id: member.id };
  send(socket, { t: 'room', code: room.code, you: member.id, state: room.state, ...roster(room) });
  broadcast(room, { t: 'members', ...roster(room) }, socket);
}

function leave(socket) {
  const session = socket.session;
  if (!session) return;
  socket.session = null;
  const { room, id } = session;
  room.members.delete(id);
  if (room.members.size === 0) {
    rooms.delete(room.code);
    return;
  }
  // L'hôte parti, le plus ancien membre prend la main : le Jam ne s'arrête pas pour les autres.
  if (room.host === id) room.host = room.members.keys().next().value;
  broadcast(room, { t: 'members', ...roster(room) });
}

const verified = new Map();

async function verifyAccount(token) {
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const known = verified.get(tokenHash);
  if (known && known.until > Date.now()) return known.key;
  const key = await askSpotify(token);
  if (key) {
    if (verified.size >= MAX_VERIFIED) verified.delete(verified.keys().next().value);
    verified.set(tokenHash, { key, until: Date.now() + VERIFIED_TTL_MS });
  }
  return key;
}

async function askSpotify(token) {
  const response = await fetch(SPOTIFY_ME, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
  if (!response.ok) {
    console.warn(`jam: compte refusé par Spotify (${response.status}${response.headers.get('retry-after') ? `, réessayer dans ${response.headers.get('retry-after')} s` : ''})`);
    return null;
  }
  const me = await response.json();
  return typeof me?.id === 'string' && me.id ? createHash('sha256').update(me.id).digest('hex') : null;
}

function devicesOf(account) {
  return [...account.sockets].map((socket) => socket.device).filter(Boolean);
}

function shareDevices(account) {
  const payload = { t: 'devices', devices: devicesOf(account), now: Date.now() };
  for (const socket of account.sockets) send(socket, payload);
}

function leaveAccount(socket) {
  const key = socket.account;
  if (!key) return;
  socket.account = null;
  const account = accounts.get(key);
  if (!account) return;
  account.sockets.delete(socket);
  account.touched = Date.now();
  if (socket.device) shareDevices(account);
  socket.device = null;
}

const handlers = {
  async account(socket, message) {
    if (socket.account || socket.verifying) return fail(socket, 'already_in');
    socket.verifying = true;
    let key = null;
    try {
      key = await verifyAccount(message.token);
    } catch {
      key = null;
    } finally {
      socket.verifying = false;
    }
    if (!key) return fail(socket, 'account_refused');
    if (socket.readyState !== socket.OPEN) return undefined;
    let account = accounts.get(key);
    if (!account) {
      if (accounts.size >= MAX_ACCOUNTS) return fail(socket, 'full_server');
      account = { sockets: new Set(), prefs: null, at: 0, touched: Date.now() };
      accounts.set(key, account);
    }
    if (account.sockets.size >= MAX_ACCOUNT_SOCKETS) return fail(socket, 'full_account');
    account.sockets.add(socket);
    account.touched = Date.now();
    socket.account = key;
    return send(socket, { t: 'account', prefs: account.prefs, at: account.at, devices: devicesOf(account), now: Date.now() });
  },
  device(socket, message) {
    const account = socket.account && accounts.get(socket.account);
    if (!account) return fail(socket, 'not_in');
    const { t, ...device } = message;
    // Même appareil revenu sur une nouvelle connexion avant que l'ancienne ne soit coupée : une seule ligne.
    for (const other of account.sockets) if (other !== socket && other.device?.id === device.id) other.device = null;
    socket.device = { ...device, at: Date.now() };
    account.touched = socket.device.at;
    shareDevices(account);
    return undefined;
  },
  prefs(socket, message) {
    const account = socket.account && accounts.get(socket.account);
    if (!account) return fail(socket, 'not_in');
    account.prefs = message.prefs;
    account.at = Date.now();
    account.touched = account.at;
    for (const other of account.sockets) if (other !== socket) send(other, { t: 'prefs', prefs: account.prefs, at: account.at });
    return undefined;
  },
  create(socket, message) {
    if (socket.session) return fail(socket, 'already_in');
    if (rooms.size >= MAX_ROOMS) return fail(socket, 'full_server');
    const room = { code: newCode(), host: null, open: false, members: new Map(), state: null, touched: Date.now() };
    rooms.set(room.code, room);
    enter(socket, room, message.name);
    room.host = socket.session.id;
    send(socket, { t: 'members', ...roster(room) });
  },
  join(socket, message) {
    if (socket.session) return fail(socket, 'already_in');
    const room = rooms.get(message.code);
    if (!room) return fail(socket, 'unknown_code');
    if (room.members.size >= MAX_MEMBERS) return fail(socket, 'full_room');
    enter(socket, room, message.name);
  },
  leave(socket) {
    leave(socket);
    send(socket, { t: 'left' });
  },
  open(socket, message) {
    const session = socket.session;
    if (!session || session.room.host !== session.id) return fail(socket, 'not_host');
    session.room.open = message.open;
    broadcast(session.room, { t: 'members', ...roster(session.room) });
  },
  ping(socket, message) {
    send(socket, { t: 'pong', at: message.at, now: Date.now() });
  },
  state(socket, message) {
    const session = socket.session;
    if (!session) return fail(socket, 'not_in');
    const { room, id } = session;
    if (room.host !== id && !room.open) return fail(socket, 'not_allowed');
    room.state = { uri: message.uri, position: message.position, paused: message.paused, rate: message.rate, pitch: message.pitch, by: id, at: Date.now() };
    room.touched = room.state.at;
    broadcast(room, { t: 'state', ...room.state }, socket);
  },
};

function allowed(socket) {
  const now = Date.now();
  socket.tokens = Math.min(BURST, socket.tokens + ((now - socket.refilled) / 1000) * REFILL_PER_SECOND);
  socket.refilled = now;
  if (socket.tokens < 1) return false;
  socket.tokens -= 1;
  return true;
}

function addressOf(request) {
  const forwarded = request.headers['cf-connecting-ip'] ?? request.headers['x-forwarded-for']?.split(',')[0];
  return (typeof forwarded === 'string' && forwarded.trim()) || request.socket.remoteAddress || 'unknown';
}

// Compteur de téléchargements des plugins de la Boutique : un petit fichier JSON chargé au démarrage,
// incrémenté quand l'app signale une installation, et resservi pour trier la Boutique du plus installé au moins.
const DOWNLOADS_FILE = process.env.PLUGIN_DOWNLOADS_FILE ?? new URL('./data/plugin-downloads.json', import.meta.url).pathname;
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DOWNLOAD_THROTTLE_MS = 24 * 60 * 60 * 1000;
const MAX_RECENT_INSTALLS = 20_000;
const MAX_BODY_BYTES = 2048;
const SAVE_DELAY_MS = 2000;
// Seuls les plugins publiés sont comptés : sans ça, n'importe qui remplirait le fichier de faux noms.
const PLUGIN_CATALOG = process.env.PLUGIN_CATALOG ?? 'https://raw.githubusercontent.com/Codealuxz/SpotiRust-Plugins/dist/index.json';
const CATALOG_FRESH_MS = 10 * 60 * 1000;
const CATALOG_RETRY_MS = 30_000;

const downloads = loadDownloads();
const lastPing = new Map();
let saveTimer = null;
const catalog = { ids: new Set(), checkedAt: 0, freshFor: 0, loading: null };

function loadDownloads() {
  try {
    const raw = JSON.parse(readFileSync(DOWNLOADS_FILE, 'utf8'));
    const map = new Map();
    for (const [id, count] of Object.entries(raw)) {
      if (PLUGIN_ID.test(id) && Number.isInteger(count) && count >= 0) map.set(id, count);
    }
    return map;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`compteur plugins : lecture impossible (${error.message})`);
      // Fichier abîmé : mis de côté, pour ne pas l'écraser à la prochaine installation.
      try {
        renameSync(DOWNLOADS_FILE, `${DOWNLOADS_FILE}.${Date.now()}.abime`);
      } catch (renameError) {
        console.error(`compteur plugins : mise de côté impossible (${renameError.message})`);
      }
    }
    return new Map();
  }
}

// Écrit à côté puis renomme : une coupure en pleine écriture ne laisse jamais un fichier à moitié vide.
function writeDownloads() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    mkdirSync(dirname(DOWNLOADS_FILE), { recursive: true });
    writeFileSync(`${DOWNLOADS_FILE}.tmp`, JSON.stringify(Object.fromEntries(downloads)));
    renameSync(`${DOWNLOADS_FILE}.tmp`, DOWNLOADS_FILE);
  } catch (error) {
    console.error(`compteur plugins : écriture impossible (${error.message})`);
  }
}

function saveDownloads() {
  saveTimer ??= setTimeout(writeDownloads, SAVE_DELAY_MS);
}

async function refreshCatalog() {
  catalog.checkedAt = Date.now();
  try {
    const response = await fetch(PLUGIN_CATALOG, { signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`réponse ${response.status}`);
    const { plugins } = await response.json();
    catalog.ids = new Set(plugins.map((plugin) => plugin.id));
    catalog.freshFor = CATALOG_FRESH_MS;
  } catch (error) {
    // GitHub injoignable : le dernier catalogue connu reste valable.
    catalog.freshFor = CATALOG_RETRY_MS;
    console.error(`compteur plugins : catalogue injoignable (${error.message})`);
  }
}

async function isPublished(id) {
  if (Date.now() - catalog.checkedAt >= catalog.freshFor) {
    catalog.loading ??= refreshCatalog().finally(() => { catalog.loading = null; });
  }
  if (catalog.loading) await catalog.loading;
  return catalog.ids.has(id);
}

// Une même adresse ne compte qu'une fois par jour et par plugin : garde-fou contre le gonflage.
function countInstall(address, id) {
  const now = Date.now();
  const key = `${address}:${id}`;
  if (now - (lastPing.get(key) ?? 0) >= DOWNLOAD_THROTTLE_MS) {
    downloads.set(id, (downloads.get(id) ?? 0) + 1);
    lastPing.delete(key);
    lastPing.set(key, now);
    if (lastPing.size > MAX_RECENT_INSTALLS) lastPing.delete(lastPing.keys().next().value);
    saveDownloads();
  }
  return downloads.get(id) ?? 0;
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('corps trop lourd'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

const http = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  if (request.method === 'GET' && request.url === '/plugins/downloads') {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ downloads: Object.fromEntries(downloads) }));
    return;
  }
  if (request.method === 'POST' && request.url === '/plugins/install') {
    readBody(request, MAX_BODY_BYTES).then(async (raw) => {
      let id = null;
      try {
        id = JSON.parse(raw)?.id;
      } catch {
        // corps illisible : traité comme invalide
      }
      if (typeof id !== 'string' || !PLUGIN_ID.test(id)) {
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'identifiant invalide' }));
        return;
      }
      if (!(await isPublished(id))) {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'plugin inconnu' }));
        return;
      }
      const count = countInstall(addressOf(request), id);
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ id, downloads: count }));
    }).catch(() => {
      response.writeHead(413, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'corps trop lourd' }));
    });
    return;
  }
  response.writeHead(404, { 'Content-Type': 'text/plain' });
  response.end('Not found');
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

http.on('upgrade', (request, socket, head) => {
  const address = addressOf(request);
  const open = perAddress.get(address) ?? 0;
  if (request.url !== '/jam' || !ALLOWED_ORIGINS.includes(request.headers.origin) || open >= MAX_SOCKETS_PER_ADDRESS) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (client) => {
    perAddress.set(address, open + 1);
    client.address = address;
    wss.emit('connection', client);
  });
});

wss.on('connection', (socket) => {
  Object.assign(socket, { session: null, account: null, device: null, verifying: false, alive: true, tokens: BURST, refilled: Date.now() });
  socket.on('pong', () => {
    socket.alive = true;
  });
  socket.on('message', (raw, isBinary) => {
    if (isBinary || !allowed(socket)) return fail(socket, 'rejected');
    let parsed;
    try {
      parsed = messages.safeParse(JSON.parse(raw.toString('utf8')));
    } catch {
      return fail(socket, 'invalid');
    }
    if (!parsed.success) return fail(socket, 'invalid');
    return Promise.resolve(handlers[parsed.data.t](socket, parsed.data)).catch(() => fail(socket, 'invalid'));
  });
  socket.on('error', () => socket.terminate());
  socket.on('close', () => {
    leave(socket);
    leaveAccount(socket);
    const left = (perAddress.get(socket.address) ?? 1) - 1;
    if (left > 0) perAddress.set(socket.address, left);
    else perAddress.delete(socket.address);
  });
});

setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.alive) {
      socket.terminate();
      continue;
    }
    socket.alive = false;
    socket.ping();
  }
}, HEARTBEAT_MS);

// L'hôte renvoie sa position à chaque appel : les invités corrigent ainsi leur dérive en continu.
setInterval(() => {
  for (const room of rooms.values()) {
    const host = room.members.get(room.host);
    if (host && room.members.size > 1) send(host.socket, { t: 'sync' });
  }
}, SYNC_MS);

setInterval(() => {
  const limit = Date.now() - ROOM_IDLE_MS;
  for (const [key, account] of accounts) if (account.sockets.size === 0 && account.touched < limit) accounts.delete(key);
  for (const [hash, entry] of verified) if (entry.until <= Date.now()) verified.delete(hash);
  for (const room of rooms.values()) {
    if (room.touched > limit) continue;
    for (const member of room.members.values()) {
      send(member.socket, { t: 'closed', reason: 'idle' });
      member.socket.close();
    }
  }
}, SWEEP_MS);

http.listen(PORT, () => console.log(`jam: en écoute sur ${PORT}`));

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (saveTimer) writeDownloads();
    for (const socket of wss.clients) socket.close(1001);
    http.close(() => process.exit(0));
  });
}
