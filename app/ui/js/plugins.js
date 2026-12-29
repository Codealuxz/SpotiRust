import { request, send, on, log as nativeLog } from './bridge.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import * as player from './player.js';
import * as api from './api.js';
import { notify, openDialog } from './menu.js';
import { writeClipboard } from './actions.js';
import { setPluginEffects } from './fx.js';

// Plugins de l'utilisateur : la liste vient de l'app, qui surveille le dossier et prévient à chaque changement.
// Un script de plugin est un module ES qui exporte `activate(spotirust)` ; tout ce qu'il ajoute par l'API
// est retiré à sa désactivation ou à son rechargement.

const STORAGE_PREFIX = 'spotirust.plugin.';
const PARAM_SEND_MS = 30;

let plugins = [];
const listeners = new Set();
const running = new Map();
// Révision dont le script a échoué : pas de nouvel essai tant que le fichier n'a pas changé.
const failed = new Map();
const buttons = new Map();
const settingsPages = new Map();
const tabs = new Map();
const tabListeners = new Set();
const injections = new Map();
const pageListeners = new Set();
let nextInjection = 1;

// Points d'ancrage stables : les plugins s'y accrochent sans dépendre des classes internes, qui peuvent changer.
const SLOTS = {
  shell: '.shell',
  sidebar: '.sidebar',
  nav: '.sidebar .nav',
  main: '.main',
  player: '.player',
  'player-now': '.player .now',
  'player-controls': '.player .controls',
  'player-side': '.player .side',
  'side-panel': '.side-panel',
  titlebar: '.titlebar',
};
export const SLOT_NAMES = Object.keys(SLOTS);

// Les plugins écrivent les chemins de la documentation Spotify (« /me/tracks ») ; SpotiRust les préfixe de la version.
function spotifyPath(path) {
  const clean = String(path).startsWith('/') ? String(path) : `/${path}`;
  return clean.startsWith('/v1/') ? clean : `/v1${clean}`;
}

export function markSlots(root = document) {
  for (const [name, selector] of Object.entries(SLOTS)) {
    const node = root.querySelector(selector) ?? document.querySelector(selector);
    if (node) node.dataset.slot = name;
  }
  for (const injection of injections.values()) attach(injection);
}

function attach(injection) {
  const target = document.querySelector(`[data-slot="${injection.slot}"]`);
  if (!target || target.contains(injection.node)) return;
  if (injection.position === 'prepend') target.prepend(injection.node);
  else if (injection.position === 'before') target.before(injection.node);
  else if (injection.position === 'after') target.after(injection.node);
  else target.append(injection.node);
}

export function pageShown(route, view) {
  for (const listener of pageListeners) {
    try {
      listener(route, view);
    } catch (error) {
      console.error('[plugin] onPage', error);
    }
  }
}
let slot = null;
let router = null;
let started = false;

function emit() {
  setPluginEffects(plugins.some((plugin) => plugin.enabled && plugin.effect && !plugin.error));
  for (const listener of listeners) listener(plugins);
}

export function listPlugins() {
  return plugins;
}

export function onPluginsChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function pluginsFolder() {
  send('plugins_folder');
}

export function openPluginGuide() {
  send('store_guide');
}

export function openPluginAuthor(login) {
  send('store_author', { login });
}

export function storeList(fresh = false) {
  return request('store_list', { fresh });
}

// Un plugin installé depuis la Boutique est activé dès que le registre l'a chargé.
export async function storeInstall(id) {
  const result = await request('store_install', { plugin: id });
  if (result?.error) throw new Error(result.error);
  await new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      stop();
      resolve();
    };
    const check = (plugins) => {
      if (plugins.some((plugin) => plugin.id === id && plugin.version === result.version)) done();
    };
    const timer = setTimeout(done, 5000);
    const stop = onPluginsChange(check);
    check(listPlugins());
  });
  const installed = listPlugins().find((plugin) => plugin.id === id);
  if (installed && !installed.enabled && !installed.error) await setPluginEnabled(id, true);
  return result.version;
}

export async function storeRemove(id) {
  const result = await request('store_remove', { plugin: id });
  if (result?.error) throw new Error(result.error);
}

export async function setPluginEnabled(id, enabled) {
  await request('plugin_enable', { plugin: id, on: enabled });
}

export async function resetPluginParams(id) {
  await request('plugin_reset', { plugin: id });
}

// Un curseur glissé envoie des dizaines de valeurs : seule la dernière de chaque fenêtre part.
const paramQueue = new Map();
export function setPluginParam(id, index, value) {
  const plugin = plugins.find((entry) => entry.id === id);
  if (plugin?.effect) plugin.effect.values[index] = value;
  const key = `${id}:${index}`;
  const waiting = paramQueue.has(key);
  paramQueue.set(key, value);
  if (waiting) return;
  setTimeout(() => {
    const latest = paramQueue.get(key);
    paramQueue.delete(key);
    send('plugin_param', { plugin: id, index, value: latest });
  }, PARAM_SEND_MS);
}

export function pluginSettingsPages() {
  return [...settingsPages.values()];
}

export function pluginTabs() {
  return [...tabs.values()];
}

export function pluginTab(key) {
  return tabs.get(key) ?? null;
}

export function onPluginTabs(listener) {
  tabListeners.add(listener);
  return () => tabListeners.delete(listener);
}

function emitTabs() {
  for (const listener of tabListeners) listener(pluginTabs());
}

export function openPluginsSettings() {
  router?.navigate({ name: 'settings', tab: 'plugins' });
}

// Ordre des widgets de la page Effets : les effets de plugins sont joués dans cet ordre.
export function setPluginOrder(ids) {
  send('plugin_order', { order: ids });
}

/* Emplacement de la barre de lecture : recréé à chaque rendu de l'app, rempli avec les boutons déjà ajoutés. */
export function pluginSlot(currentRouter) {
  router = currentRouter;
  slot = el('div', { class: 'plugin-slot' }, [...buttons.values()]);
  return slot;
}

function storageFor(id) {
  const key = (name) => `${STORAGE_PREFIX}${id}.${name}`;
  return {
    get(name, fallback = null) {
      try {
        const raw = localStorage.getItem(key(name));
        return raw === null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(name, value) {
      localStorage.setItem(key(name), JSON.stringify(value));
    },
    remove(name) {
      localStorage.removeItem(key(name));
    },
  };
}

function svgIcon(markup, size) {
  const holder = document.createElement('span');
  holder.className = 'plugin-icon';
  holder.style.setProperty('--size', `${size}px`);
  // Sans espace de noms, le SVG est lu comme du XML quelconque et ne s'affiche pas : on l'ajoute s'il manque.
  const source = /<svg[^>]*\sxmlns=/i.test(markup) ? String(markup) : String(markup).replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  const parsed = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement;
  if (parsed.namespaceURI === 'http://www.w3.org/2000/svg' && parsed.localName === 'svg') {
    if (!parsed.hasAttribute('fill')) parsed.setAttribute('fill', 'currentColor');
    for (const node of parsed.querySelectorAll('script, foreignObject')) node.remove();
    for (const node of [parsed, ...parsed.querySelectorAll('*')]) {
      for (const attribute of [...node.attributes]) if (/^on/i.test(attribute.name) || /javascript:/i.test(attribute.value)) node.removeAttribute(attribute.name);
    }
    parsed.setAttribute('width', size);
    parsed.setAttribute('height', size);
    holder.append(document.importNode(parsed, true));
  }
  return holder;
}

// Plugins dont le son est joué par le trackpad : rendu quand ils sont coupés ou rechargés.
const followers = new Set();

// Ponts natifs réservés à un plugin précis : ils donnent accès à un compte (jetons, secret), pas à l'interface.
const NATIVE_BRIDGES = {
  'sb-music': { name: 'sbm', types: new Set(['sbm_state', 'sbm_set_app', 'sbm_backup', 'sbm_login', 'sbm_logout', 'sbm_search', 'sbm_export']) },
};

// Dernier état de Crossfade remis au plugin, qui le garde en mémoire : corrigé sur place si la connexion est perdue.
const sbm = { state: null, expired: false };
export const sbmExpired = () => sbm.expired;

async function sbmRequest(type, fields) {
  const reply = await request(type, fields);
  if (typeof reply?.connected === 'boolean') {
    sbm.state = reply;
    if (reply.connected) sbm.expired = false;
  }
  if (type === 'sbm_logout') sbm.expired = false;
  if (type === 'sbm_search' && reply?.error && sbm.state?.connected) {
    const fresh = await request('sbm_state');
    if (fresh && !fresh.connected) {
      sbm.state.connected = false;
      sbm.expired = true;
    }
  }
  return reply;
}

function nativeBridges(plugin) {
  const bridge = NATIVE_BRIDGES[plugin.id];
  if (!bridge) return {};
  return {
    [bridge.name]: Object.freeze({
      request(type, fields = {}) {
        if (!bridge.types.has(type)) return Promise.reject(new Error(`[plugin ${plugin.id}] message « ${type} » refusé`));
        return sbmRequest(type, fields);
      },
    }),
  };
}

function buildApi(plugin, cleanups) {
  const later = (dispose) => {
    cleanups.push(dispose);
    return dispose;
  };
  const prefix = `[plugin ${plugin.id}]`;
  // Sorties publiées par l'effet : toutes les valeurs, et les mêmes rangées par nom.
  async function readOutputs() {
    const values = (await request('plugin_outputs', { plugin: plugin.id })) ?? [];
    const byId = {};
    (current().effect?.outputs ?? []).forEach((output, index) => {
      byId[output.id] = values[index] ?? 0;
    });
    return { values, byId };
  }

  const paramIndex = (paramId) => plugin.effect?.params.findIndex((param) => param.id === paramId) ?? -1;
  const current = () => plugins.find((entry) => entry.id === plugin.id) ?? plugin;

  return Object.freeze({
    id: plugin.id,
    manifest: Object.freeze({ name: plugin.name, version: plugin.version, author: plugin.author, description: plugin.description }),
    log: (...parts) => {
      console.log(prefix, ...parts);
      nativeLog(`${prefix} ${parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ')}`);
    },
    onDispose: (dispose) => later(dispose),
    storage: storageFor(plugin.id),

    player: Object.freeze({
      state: () => player.getState(),
      position: () => player.currentPosition(),
      onChange: (listener) => later(player.subscribe(listener)),
      onTrack(listener) {
        let uri = player.getState().track?.uri ?? null;
        return later(player.subscribe((state) => {
          const next = state.track?.uri ?? null;
          if (next === uri) return;
          uri = next;
          listener(state.track, state);
        }));
      },
      onTick: (listener) => later(player.onTick(listener)),
      play: (options) => player.play(options),
      toggle: () => player.toggle(),
      next: () => player.next(),
      previous: () => player.previous(),
      seek: (milliseconds) => player.seek(milliseconds),
      setVolume: (volume) => player.setVolume(volume),
      registerFallback: (provider) => later(player.registerFallback(provider)),
    }),

    spotify: Object.freeze({
      get: (path, query) => api.get(spotifyPath(path), query),
      put: (path, options) => api.put(spotifyPath(path), options),
      post: (path, options) => api.post(spotifyPath(path), options),
      del: (path, options) => api.del(spotifyPath(path), options),
      onResponse: (listener) => later(api.onResponse(listener)),
    }),
    ...nativeBridges(plugin),

    effect: Object.freeze({
      params: () => current().effect?.params ?? [],
      get(paramId) {
        const index = paramIndex(paramId);
        return index < 0 ? undefined : current().effect.values[index];
      },
      set(paramId, value) {
        const index = paramIndex(paramId);
        if (index < 0) throw new Error(`${prefix} réglage « ${paramId} » inconnu`);
        setPluginParam(plugin.id, index, Number(value));
      },
      reset: () => resetPluginParams(plugin.id),
      clear: () => send('plugin_clear', { plugin: plugin.id }),
      outputs: readOutputs,
      watch(listener, { fps = 30 } = {}) {
        let stopped = false;
        let waiting = false;
        const period = 1000 / Math.min(60, Math.max(1, fps));
        const timer = setInterval(async () => {
          if (waiting || document.hidden) return;
          waiting = true;
          try {
            const outputs = await readOutputs();
            if (!stopped) listener(outputs.byId, outputs.values);
          } catch (error) {
            console.error(prefix, error);
          } finally {
            waiting = false;
          }
        }, period);
        return later(() => {
          stopped = true;
          clearInterval(timer);
        });
      },
    }),

    // Moteur du trackpad Force Touch (Mac) : ailleurs, tout répond « non » sans erreur.
    trackpad: Object.freeze({
      available: async () => Boolean((await request('haptic_status'))?.trackpad),
      play: async ({ tones, ms = 60, level = 1 }) => Boolean(await request('trackpad_play', { tones: tones.map(([hz, amp = 1]) => [Number(hz), Number(amp)]), ms: Number(ms), level: Number(level) })),
      async follow(on = true) {
        const playing = Boolean(await request('trackpad_follow', { plugin: on ? plugin.id : null }));
        if (on && playing && !followers.has(plugin.id)) {
          followers.add(plugin.id);
          later(() => {
            followers.delete(plugin.id);
            request('trackpad_follow', { plugin: null }).catch((error) => console.error(prefix, error));
          });
        }
        return playing;
      },
    }),

    ui: Object.freeze({
      el,
      icon: (name, size = 18) => icon(name, size),
      toast: (text) => notify(String(text)),
      dialog: (options) => openDialog(options),
      copy: (text) => writeClipboard(String(text)),
      navigate: (route) => router?.navigate(route),
      style(css) {
        const node = el('style', { attrs: { 'data-plugin': plugin.id } });
        node.textContent = String(css);
        document.head.append(node);
        return later(() => node.remove());
      },
      addButton({ label, icon: iconName = null, svg = null, onClick }) {
        const key = `${plugin.id}:${buttons.size}:${label}`;
        const content = svg ? svgIcon(svg, 18) : icon(iconName ?? 'sparkle', 18);
        const node = el('button', { class: 'control plugin-button', attrs: { type: 'button', 'aria-label': label, title: label, 'data-plugin': plugin.id } }, [content]);
        node.addEventListener('click', (event) => Promise.resolve(onClick?.(event)).catch((error) => console.error(prefix, error)));
        buttons.set(key, node);
        slot?.append(node);
        return later(() => {
          buttons.delete(key);
          node.remove();
        });
      },
      slots: SLOT_NAMES,
      slot: (name) => document.querySelector(`[data-slot="${name}"]`),
      inject(slotName, node, { position = 'append' } = {}) {
        if (!SLOTS[slotName]) throw new Error(`${prefix} point d'ancrage « ${slotName} » inconnu (${SLOT_NAMES.join(', ')})`);
        node.dataset.plugin = plugin.id;
        const key = nextInjection++;
        const injection = { slot: slotName, node, position };
        injections.set(key, injection);
        attach(injection);
        return later(() => {
          injections.delete(key);
          node.remove();
        });
      },
      onPage(listener) {
        pageListeners.add(listener);
        return later(() => pageListeners.delete(listener));
      },
      addTab({ title, icon: iconName = null, svg = null, render }) {
        const key = `${plugin.id}:${tabs.size}:${String(title)}`.replace(/[^a-z0-9:_-]/gi, '-');
        const tab = { key, plugin: plugin.id, title: String(title), iconNode: () => (svg ? svgIcon(svg, 17) : icon(iconName ?? 'sparkle', 17)), render };
        tabs.set(key, tab);
        emitTabs();
        return later(() => {
          tabs.delete(key);
          emitTabs();
          if (router?.current?.()?.name === 'plugin' && router.current().id === key) router.navigate({ name: 'home' });
        });
      },
      addSettingsPage({ title, intro = '', render, replacesControls = false }) {
        const key = `${plugin.id}:${title}`;
        settingsPages.set(key, { key, plugin: plugin.id, title: String(title), intro: String(intro), render, replacesControls: Boolean(replacesControls) });
        emit();
        return later(() => {
          settingsPages.delete(key);
          emit();
        });
      },
    }),
  });
}

function stop(id) {
  const entry = running.get(id);
  if (!entry) return;
  running.delete(id);
  for (const dispose of entry.cleanups.reverse()) {
    try {
      dispose();
    } catch (error) {
      console.error(`[plugin ${id}] nettoyage`, error);
    }
  }
  for (const node of document.querySelectorAll(`link[data-plugin="${id}"]`)) node.remove();
}

async function launch(plugin) {
  const cleanups = [];
  const entry = { revision: plugin.revision, cleanups };
  running.set(plugin.id, entry);
  if (plugin.style) {
    const link = el('link', { attrs: { rel: 'stylesheet', href: plugin.style, 'data-plugin': plugin.id } });
    document.head.append(link);
  }
  if (!plugin.script) return;
  try {
    const module = await import(plugin.script);
    if (running.get(plugin.id) !== entry) return;
    const activate = module.activate ?? module.default;
    if (typeof activate !== 'function') throw new Error('le script n’exporte pas de fonction activate');
    const dispose = await activate(buildApi(plugin, cleanups));
    if (typeof dispose === 'function') cleanups.push(dispose);
    nativeLog(`[plugin ${plugin.id}] activé (révision ${plugin.revision})`);
  } catch (error) {
    console.error(`[plugin ${plugin.id}]`, error);
    nativeLog(`[plugin ${plugin.id}] erreur : ${error?.message ?? error}`);
    plugin.scriptError = String(error?.message ?? error);
    failed.set(plugin.id, plugin.revision);
    stop(plugin.id);
    emit();
  }
}

// Démarre ce qui vient d'être activé ou modifié, arrête ce qui a été coupé ou supprimé.
function reconcile() {
  for (const id of [...running.keys()]) {
    const plugin = plugins.find((entry) => entry.id === id);
    if (!plugin || !plugin.enabled || plugin.revision !== running.get(id).revision) stop(id);
  }
  for (const plugin of plugins) {
    if (plugin.enabled && (plugin.script || plugin.style) && !running.has(plugin.id) && failed.get(plugin.id) !== plugin.revision) launch(plugin);
  }
}

function accept(list) {
  const previous = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  plugins = (Array.isArray(list) ? list : []).map((plugin) => {
    const before = previous.get(plugin.id);
    return before?.revision === plugin.revision && before.scriptError ? { ...plugin, scriptError: before.scriptError } : plugin;
  });
  reconcile();
  emit();
}

export function initPlugins() {
  if (started) return;
  started = true;
  on('plugins', accept);
  on('plugin_failed', ({ id, reason }) => notify(`Plugin ${id} arrêté : ${reason}`));
  request('plugins_list').then(accept);
}
