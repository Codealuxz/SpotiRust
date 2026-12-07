// Vérifie le canal Linux sans navigateur : un faux Chrome reste ouvert, ce script joue le rôle de la page.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const BASE = 'http://127.0.0.1:8888';
const ORIGIN = BASE;
const binary = process.argv[2];
const home = mkdtempSync(join(tmpdir(), 'spotirust-'));
const fakeBrowser = join(home, 'fake-chrome');
writeFileSync(fakeBrowser, '#!/bin/sh\nexec sleep 600\n');
chmodSync(fakeBrowser, 0o755);

const app = spawn(binary, [], { env: { ...process.env, HOME: home, SPOTIRUST_BROWSER: fakeBrowser }, stdio: 'inherit' });
const exited = new Promise((resolve) => app.on('exit', (code) => resolve(code)));

function fail(message) {
  console.error(`ÉCHEC : ${message}`);
  app.kill('SIGKILL');
  process.exit(1);
}

function call(method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${BASE}${path}`, { method, headers }, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, text }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const { status } = await call('GET', '/');
      if (status === 200) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  fail('le serveur local ne répond pas');
}

function openEvents(key) {
  const messages = [];
  const waiters = [];
  http.get(`${BASE}/events?k=${key}`, (response) => {
    if (response.statusCode !== 200) fail(`flux refusé (${response.statusCode})`);
    let buffer = '';
    response.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const data = buffer.slice(0, end).split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
        buffer = buffer.slice(end + 2);
        messages.push(JSON.parse(data));
        waiters.splice(0).forEach((wake) => wake());
      }
    });
  });
  return async (test, label) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const found = messages.find(test);
      if (found) return found;
      await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 200); });
    }
    fail(`pas de réponse pour ${label}`);
  };
}

await waitForServer();
if ((await call('POST', '/ipc-key', { headers: { Origin: 'https://exemple.invalid' } })).status !== 403) fail('clé donnée à une autre origine');
const keyResponse = await call('POST', '/ipc-key', { headers: { Origin: ORIGIN } });
if (keyResponse.status !== 200 || !/^[0-9a-f]{32}$/.test(keyResponse.text)) fail(`clé non reçue (${keyResponse.status})`);
const key = keyResponse.text;
if ((await call('POST', '/ipc-key', { headers: { Origin: ORIGIN } })).status !== 403) fail('clé donnée deux fois');
if ((await call('GET', '/events?k=0000')).status !== 403) fail('flux ouvert sans la bonne clé');

const waitFor = openEvents(key);
const batch = JSON.stringify([{ type: 'auth_state', id: 7 }, { type: 'store_get', id: 8, key: 'test' }]);
if ((await call('POST', '/ipc', { headers: { Origin: ORIGIN }, body: batch })).status !== 403) fail('message accepté sans clé');
if ((await call('POST', '/ipc', { headers: { Origin: 'https://exemple.invalid', 'X-Ipc-Key': key }, body: batch })).status !== 403) fail('message accepté d’une autre origine');
const sent = await call('POST', '/ipc', { headers: { Origin: ORIGIN, 'X-Ipc-Key': key }, body: batch });
if (sent.status !== 204) fail(`lot refusé (${sent.status})`);
const auth = await waitFor((message) => message.r === 7, 'auth_state');
if (auth.p.loggedIn !== false) fail('état de connexion inattendu');
await waitFor((message) => message.r === 8, 'store_get');

await call('POST', '/ipc', { headers: { Origin: ORIGIN, 'X-Ipc-Key': key }, body: JSON.stringify([{ type: 'close' }]) });
const code = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('délai'), 8000))]);
if (code !== 0) fail(`l'app ne s'est pas fermée proprement (${code})`);
console.log('Pont Linux : OK');
