const pending = new Map();
const listeners = new Map();
let nextId = 1;

const KEY_STORAGE = 'spotirust.ipc-key';
const RECONNECT_MS = 1000;

// Sous Linux, la page tourne dans Chrome : les messages passent par le serveur local de l'app, dans l'ordre,
// et les réponses reviennent par un flux d'événements. La clé n'est donnée qu'une fois, à la première page ouverte.
function httpChannel() {
  const queue = [];
  let sending = false;
  const key = (async () => {
    const saved = sessionStorage.getItem(KEY_STORAGE);
    if (saved) return saved;
    const response = await fetch('/ipc-key', { method: 'POST' });
    if (!response.ok) throw new Error(`clé du canal refusée (${response.status})`);
    const fresh = await response.text();
    sessionStorage.setItem(KEY_STORAGE, fresh);
    return fresh;
  })();

  async function flush() {
    if (sending || queue.length === 0) return;
    sending = true;
    const batch = queue.splice(0);
    try {
      const response = await fetch('/ipc', { method: 'POST', headers: { 'X-Ipc-Key': await key }, body: `[${batch.join(',')}]` });
      if (!response.ok) console.error(`[ipc] lot refusé (${response.status})`);
    } catch (error) {
      console.error('[ipc] lot non envoyé', error);
    }
    sending = false;
    flush();
  }

  function listen(native) {
    key.then((value) => {
      const source = new EventSource(`/events?k=${encodeURIComponent(value)}`);
      source.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if ('r' in message) native.resolve(message.r, message.p);
        else native.emit(message.e, message.p);
      };
      source.onerror = () => {
        source.close();
        setTimeout(() => listen(native), RECONNECT_MS);
      };
    }, (error) => console.error('[ipc]', error));
  }

  return {
    postMessage(text) {
      queue.push(text);
      flush();
    },
    listen,
  };
}

const channel = window.ipc ?? httpChannel();

function post(message) {
  channel.postMessage(JSON.stringify(message));
}

window.__native = {
  resolve(id, payload) {
    const resolve = pending.get(id);
    if (!resolve) return;
    pending.delete(id);
    resolve(payload);
  },
  emit(name, payload) {
    for (const listener of listeners.get(name) ?? []) listener(payload);
  },
};
channel.listen?.(window.__native);

export function request(type, fields = {}) {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    post({ type, id, ...fields });
  });
}

export function send(type, fields = {}) {
  post({ type, ...fields });
}

export function on(name, listener) {
  if (!listeners.has(name)) listeners.set(name, new Set());
  listeners.get(name).add(listener);
}

export function log(message) {
  send('log', { message: String(message) });
}
