import WebSocket from 'ws';
const url = process.argv[2] ?? 'ws://127.0.0.1:3900/jam';
const open = (origin = 'http://127.0.0.1:8888') => new Promise((ok, ko) => { const s = new WebSocket(url, { origin }); s.inbox = []; s.on('message', (m) => s.inbox.push(JSON.parse(m))); s.on('open', () => ok(s)); s.on('error', ko); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s, m) => s.send(JSON.stringify(m));
const check = (label, ok) => { console.log(ok ? 'OK  ' : 'FAIL', label); if (!ok) process.exitCode = 1; };
const host = await open(); const guest = await open();
say(host, { t: 'create', name: 'Hôte' }); await wait(300);
const room = host.inbox.find((m) => m.t === 'room'); check('salle créée', Boolean(room?.code));
say(guest, { t: 'join', name: 'Invité', code: room.code.toLowerCase() }); await wait(300);
check('invité entré', guest.inbox.some((m) => m.t === 'room' && m.members.length === 2));
const state = { t: 'state', uri: 'spotify:track:0000000000000000000000', position: 1000, paused: false, rate: 1.25, pitch: false };
say(host, state); await wait(300);
check('état relayé à l’invité', guest.inbox.some((m) => m.t === 'state' && m.rate === 1.25 && typeof m.at === 'number'));
say(guest, state); await wait(300);
check('invité refusé hors mode ouvert', guest.inbox.some((m) => m.t === 'error' && m.code === 'not_allowed'));
say(host, { t: 'open', open: true }); await wait(200); say(guest, { ...state, position: 5000 }); await wait(300);
check('invité accepté en mode ouvert', host.inbox.some((m) => m.t === 'state' && m.position === 5000));
say(guest, { t: 'state', uri: 'http://evil', position: 0, paused: true, rate: 1, pitch: true }); await wait(200);
check('uri invalide refusée', guest.inbox.some((m) => m.t === 'error' && m.code === 'invalid'));
say(guest, { t: 'ping', at: 42 }); await wait(200);
check('pong', guest.inbox.some((m) => m.t === 'pong' && m.at === 42));
host.close(); await wait(300);
check('invité promu hôte', guest.inbox.filter((m) => m.t === 'members').at(-1)?.host === guest.inbox.find((m) => m.t === 'room').you);
const stranger = await open('https://evil.example').catch(() => null);
check('origine étrangère refusée', stranger === null);
guest.close();

// Comptes : lancer le serveur avec SPOTIFY_ME pointant sur le faux Spotify ci-dessous (port 3901).
if (process.argv[3] === 'accounts') {
  const { createServer } = await import('node:http');
  const fake = createServer((request, response) => {
    const token = request.headers.authorization?.replace('Bearer ', '');
    const id = { 'jeton-compte-a-0000000000': 'alice', 'jeton-compte-b-0000000000': 'bob' }[token];
    response.writeHead(id ? 200 : 401, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(id ? { id } : { error: 'invalid' }));
  }).listen(3901);
  const prefs = { fx: { rate: 1.1, preservePitch: true }, mix: true, mixFade: 'auto', crossfade: false, crossfadeLength: '1.5', smart: false, shuffle: ['spotify:collection'] };
  const pcA = await open(); const pcB = await open(); const other = await open(); const liar = await open();
  say(pcA, { t: 'account', token: 'jeton-compte-a-0000000000' });
  say(pcB, { t: 'account', token: 'jeton-compte-a-0000000000' });
  say(other, { t: 'account', token: 'jeton-compte-b-0000000000' });
  say(liar, { t: 'account', token: 'faux-jeton-000000000000000' });
  await wait(500);
  check('compte vérifié', pcA.inbox.some((m) => m.t === 'account' && m.prefs === null));
  check('jeton refusé', liar.inbox.some((m) => m.t === 'error' && m.code === 'account_refused'));
  say(pcA, { t: 'prefs', prefs }); await wait(300);
  check('réglages relayés au même compte', pcB.inbox.some((m) => m.t === 'prefs' && m.prefs.fx.rate === 1.1));
  check('autre compte non prévenu', !other.inbox.some((m) => m.t === 'prefs'));
  check('émetteur non renvoyé', !pcA.inbox.some((m) => m.t === 'prefs'));
  say(liar, { t: 'prefs', prefs }); await wait(200);
  check('réglages refusés sans compte', liar.inbox.some((m) => m.t === 'error' && m.code === 'not_in'));
  const late = await open(); say(late, { t: 'account', token: 'jeton-compte-a-0000000000' }); await wait(400);
  check('nouveau PC reçoit les derniers réglages', late.inbox.some((m) => m.t === 'account' && m.prefs?.mix === true));
  say(pcB, { t: 'prefs', prefs: { ...prefs, shuffle: ['<script>'] } }); await wait(200);
  check('source invalide refusée', pcB.inbox.some((m) => m.t === 'error' && m.code === 'invalid'));
  for (const s of [pcA, pcB, other, liar, late]) s.close();
  fake.close();
}
