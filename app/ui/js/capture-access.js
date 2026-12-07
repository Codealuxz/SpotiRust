import { send } from './bridge.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import { openDialog, closeMenus } from './menu.js';
import { subscribe } from './fx.js';
import { IS_MAC } from './platform.js';

const TITLE = 'Autoriser SpotiRust à entendre sa musique';
const MESSAGE = 'macOS a refusé la capture du son de l’app. En attendant, la musique joue normalement, mais sans effets, égaliseur ni jauges.';
const STEPS = [
  'Clique sur Autoriser : macOS va te reposer la question.',
  'Dans la fenêtre de macOS, choisis Autoriser.',
];

let asking = false;
let dismissed = false;

function body() {
  const settings = el('button', {
    class: 'dialog-link',
    attrs: { type: 'button' },
    on: { click: () => send('fx_open_settings') },
  }, [icon('sliders', 16), el('span', { text: 'Ouvrir les Réglages Système' })]);
  return el('div', { class: 'access-steps' }, [
    el('ol', { class: 'access-list' }, STEPS.map((step) => el('li', { text: step }))),
    settings,
  ]);
}

export function askAccess() {
  send('fx_ask_access');
}

async function offer() {
  asking = true;
  closeMenus({ refocus: false });
  const answer = await openDialog({ title: TITLE, message: MESSAGE, body: body(), confirmLabel: 'Autoriser', cancelLabel: 'Plus tard' });
  asking = false;
  if (answer) askAccess();
  else dismissed = true;
}

// Un refus fait taire les effets sans rien dire : la fenêtre le signale une fois, puis plus du tout si on la repousse.
export function initCaptureAccess() {
  if (!IS_MAC) return;
  subscribe((settings, status) => {
    if (status.reason === 'denied' && settings.engine && !asking && !dismissed) offer();
  });
}
