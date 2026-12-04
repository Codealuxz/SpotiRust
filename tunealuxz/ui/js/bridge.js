const pending = new Map();
const listeners = new Map();
let nextId = 1;

function post(message) {
  window.ipc.postMessage(JSON.stringify(message));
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
