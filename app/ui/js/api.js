import { request, log } from './bridge.js';

const STATUS_OK_MIN = 200;
const STATUS_OK_MAX = 299;
const STATUS_UNAUTHORIZED = 401;
const STATUS_RATE_LIMITED = 429;
const LOGGED_OUT = 'logged_out';
const MINUTE = 60000;
const HOUR = 60 * MINUTE;
// Après un refus pour excès de requêtes, on cesse d'interroger Spotify un moment : insister prolonge le blocage.
const COOLDOWN_MS = 1000;
const COOLDOWN_KEY = 'spotirust.cooldown';
// Spotify compte les requêtes sur une fenêtre glissante : une rafale au démarrage suffit à déclencher un blocage.
const MAX_PARALLEL = 3;
// Ancienne mémoire des réponses, tenue ici avant de passer côté Rust : à vider pour rendre la place.
const LEGACY_STORE_KEY = 'spotirust.api-cache';

// Le blocage survit à un rechargement : relancer l'app ne doit pas renvoyer une salve de requêtes refusées.
// Il est propre à une app Spotify : celui d'une autre app ne compte pas.
async function readCooldown() {
  let stored = null;
  try {
    stored = JSON.parse(localStorage.getItem(COOLDOWN_KEY));
  } catch {
    stored = null;
  }
  const apps = await request('apps');
  localStorage.removeItem(LEGACY_STORE_KEY);
  activeClientId = apps.apps?.find((entry) => entry.active)?.clientId ?? null;
  if (stored?.clientId === activeClientId && Number.isFinite(stored?.until) && stored.until > Date.now()) cooldownUntil = stored.until;
}

function waitLabel(ms) {
  if (ms >= HOUR) return `${Math.ceil(ms / HOUR)} h`;
  if (ms >= MINUTE) return `${Math.ceil(ms / MINUTE)} min`;
  return `${Math.max(1, Math.ceil(ms / 1000))} s`;
}

export const cooldownLeft = () => Math.max(0, cooldownUntil - Date.now());
export const cooldownLabel = () => waitLabel(cooldownLeft());

const rateLimitedMessage = () => `Spotify bloque les requêtes de cette app encore ${waitLabel(cooldownUntil - Date.now())}.`;
class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const pending = new Map();
const waiting = [];
let running = 0;
let cooldownUntil = 0;
let activeClientId = null;
const ready = readCooldown();

// L'espacement des appels est tenu côté Rust ; ici seul le nombre d'appels simultanés est borné,
// pour qu'une réponse déjà en mémoire ne patiente pas derrière un délai.
function pump() {
  while (running < MAX_PARALLEL && waiting.length) {
    running += 1;
    waiting.shift()().finally(() => {
      running -= 1;
      pump();
    });
  }
}

// Les commandes passent devant les lectures : un clic sur lecture n'attend pas la fin d'un chargement.
function schedule(task, urgent) {
  return new Promise((resolve, reject) => {
    const job = () => task().then(resolve, reject);
    if (urgent) waiting.unshift(job);
    else waiting.push(job);
    pump();
  });
}

// Réponses de lecture réussies, pour les plugins qui suivent les titres vus passer. Une erreur d'écouteur ne casse pas l'appel.
const responseListeners = new Set();
export function onResponse(listener) {
  const safe = (path, body) => {
    try {
      listener(path, body);
    } catch (error) {
      console.error('[api] écouteur de réponses', error);
    }
  };
  responseListeners.add(safe);
  return () => responseListeners.delete(safe);
}

async function call(method, path, options = {}) {
  await ready;
  return schedule(() => send(method, path, options), method !== 'GET');
}

// Le blocage est revérifié au moment d'envoyer : après un refus, tout ce qui attendait encore est abandonné sans toucher Spotify.
async function send(method, path, { query = {}, body = null, cachedOnly = false }) {
  if (!cachedOnly && Date.now() < cooldownUntil) throw new ApiError(STATUS_RATE_LIMITED, rateLimitedMessage());
  const response = await request('api', { method, path, query, body, cachedOnly });
  if (response.status >= STATUS_OK_MIN && response.status <= STATUS_OK_MAX) {
    if (method === 'GET') for (const listener of responseListeners) listener(path, response.body);
    return response.body;
  }
  const message = response.body?.error?.message ?? `Erreur ${response.status}`;
  if (response.status === STATUS_UNAUTHORIZED && message === LOGGED_OUT) window.__native.emit('auth', { loggedIn: false });
  // Une copie locale absente n'est pas un refus de Spotify : elle ne doit ni lancer ni raccourcir une pause.
  if (cachedOnly) throw new ApiError(response.status, message);
  if (response.status === STATUS_RATE_LIMITED) {
    const wait = Math.max(COOLDOWN_MS, (Number(response.retryAfter) || 0) * 1000);
    cooldownUntil = Date.now() + wait;
    localStorage.setItem(COOLDOWN_KEY, JSON.stringify({ clientId: activeClientId, until: cooldownUntil }));
    log(`api : trop de requêtes, pause de ${waitLabel(wait)}`);
    throw new ApiError(response.status, rateLimitedMessage());
  }
  throw new ApiError(response.status, message);
}

// La mémoire des réponses vit côté Rust : ici, deux demandes identiques en cours n'en font qu'une,
// et pendant une pause imposée par Spotify la dernière réponse connue sert de repli.
const lastKnown = (path, query) => send('GET', path, { query, cachedOnly: true });

export async function get(path, query = {}) {
  await ready;
  if (Date.now() < cooldownUntil) return lastKnown(path, query).catch(() => { throw new ApiError(STATUS_RATE_LIMITED, rateLimitedMessage()); });
  const key = `${path} ${JSON.stringify(Object.entries(query ?? {}).sort(([first], [second]) => first.localeCompare(second)))}`;
  let shared = pending.get(key);
  if (!shared) {
    shared = { promise: call('GET', path, { query }).finally(() => pending.delete(key)), taken: false };
    pending.set(key, shared);
  }
  // Chaque appelant reçoit son propre objet : plusieurs vues retouchent les listes qu'elles lisent.
  const first = !shared.taken;
  shared.taken = true;
  try {
    const value = await shared.promise;
    return first || value === null || typeof value !== 'object' ? value : structuredClone(value);
  } catch (error) {
    if (error.status !== STATUS_RATE_LIMITED) throw error;
    return lastKnown(path, query).catch(() => { throw error; });
  }
}

/** Dernière réponse connue, sans toucher au réseau ; `null` si rien n'a encore été gardé. */
export async function peek(path, query = {}) {
  await ready;
  return lastKnown(path, query).catch(() => null);
}

/**
 * Répond tout de suite avec la dernière réponse connue, puis vérifie auprès de Spotify en arrière-plan.
 * `onFresh` n'est appelé que si la réponse à jour diffère de celle déjà rendue.
 */
export async function getFast(path, query = {}, onFresh = null) {
  const known = await peek(path, query);
  if (known === null) return get(path, query);
  const before = onFresh ? JSON.stringify(known) : null;
  get(path, query).then(
    (fresh) => {
      if (onFresh && JSON.stringify(fresh) !== before) onFresh(fresh);
    },
    // La copie affichée reste la bonne tant que Spotify ne répond pas.
    (error) => log(`mise à jour différée de ${path} (${error.status ?? error.name})`),
  );
  return known;
}

// À la déconnexion : rien d'un compte ne doit être resservi au suivant.
export function clearCache() {
  cooldownUntil = 0;
  localStorage.removeItem(COOLDOWN_KEY);
}

const write = (method, path, options) => call(method, path, options);

export const put = (path, { query, body } = {}) => write('PUT', path, { query, body });
export const post = (path, { query, body } = {}) => write('POST', path, { query, body });
export const del = (path, { query, body } = {}) => write('DELETE', path, { query, body });
