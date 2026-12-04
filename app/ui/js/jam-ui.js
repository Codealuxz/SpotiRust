import { el } from './dom.js';
import { icon } from './icons.js';
import { loadProfile } from './library.js';
import { writeClipboard } from './actions.js';
import { notify } from './menu.js';
import { JAM_IDLE, JAM_CONNECTING, JAM_ON, onJam, createJam, joinJam, leaveJam, setJamOpen } from './jam.js';

const NAME_KEY = 'spotirust.jamName';
const NAME_LIMIT = 24;
const CODE_LENGTH = 6;
const LEAVE_MS = 200;
const BUTTON_LABEL = 'Jam';
const TEXTS = {
  title: 'Jam',
  intro: 'Tout le monde écoute le même titre, au même endroit et à la même vitesse. Chaque invité a besoin de SpotiRust et d’un compte Spotify Premium.',
  name: 'Ton nom',
  create: 'Créer un Jam',
  code: 'Code du Jam',
  join: 'Rejoindre',
  connecting: 'Connexion au Jam…',
  codeLabel: 'Code à partager',
  copy: 'Copier le code',
  copied: 'Code du Jam copié.',
  members: 'Participants',
  host: 'hôte',
  you: 'toi',
  open: 'Tout le monde peut contrôler',
  openHint: 'Les invités peuvent changer de titre, mettre en pause et régler la vitesse.',
  hostOnly: 'Seul l’hôte contrôle la lecture et la vitesse.',
  everyone: 'Tout le monde contrôle la lecture et la vitesse.',
  leave: 'Quitter le Jam',
  close: 'Fermer',
};
const ERRORS = {
  unknown_code: 'Aucun Jam avec ce code.',
  full_room: 'Ce Jam est complet.',
  full_server: 'Trop de Jams en cours, réessaie dans un moment.',
  unreachable: 'Serveur de Jam injoignable.',
  lost: 'Connexion au Jam perdue.',
  idle: 'Le Jam a été fermé après une longue inactivité.',
  invalid: 'Nom ou code refusé.',
};

let overlay = null;

function field(label, input) {
  return el('label', { class: 'dialog-field' }, [el('span', { class: 'dialog-label', text: label }), input]);
}

function lobby(error) {
  const name = el('input', { class: 'dialog-input', attrs: { type: 'text', maxlength: NAME_LIMIT, autocomplete: 'off', spellcheck: 'false' } });
  name.value = localStorage.getItem(NAME_KEY) ?? '';
  if (!name.value) {
    loadProfile().then((user) => {
      if (!name.value && typeof user?.display_name === 'string') name.value = user.display_name.slice(0, NAME_LIMIT);
    }).catch(() => {});
  }
  const code = el('input', { class: 'dialog-input jam-code-input', attrs: { type: 'text', maxlength: CODE_LENGTH, autocomplete: 'off', spellcheck: 'false', placeholder: 'ABC123' } });
  code.addEventListener('input', () => {
    code.value = code.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  });
  const named = () => {
    const value = name.value.trim();
    if (!value) name.focus();
    else localStorage.setItem(NAME_KEY, value);
    return value;
  };
  const create = el('button', { class: 'dialog-button is-confirm', text: TEXTS.create, attrs: { type: 'button' }, on: { click: () => named() && createJam(named()) } });
  const join = el('button', { class: 'dialog-button', text: TEXTS.join, attrs: { type: 'submit' } });
  const joinForm = el('form', { class: 'jam-join', attrs: { novalidate: true } }, [field(TEXTS.code, code), join]);
  joinForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (code.value.length !== CODE_LENGTH) code.focus();
    else if (named()) joinJam(code.value, named());
  });

  const ours = el('div', { class: 'jam-pane' }, [
    el('p', { class: 'dialog-message', text: TEXTS.intro }),
    error ? el('p', { class: 'jam-error', attrs: { role: 'alert' } }, [icon('alert', 15), el('span', { text: ERRORS[error] ?? ERRORS.unreachable })]) : null,
    field(TEXTS.name, name),
    create,
    el('div', { class: 'jam-rule' }),
    joinForm,
  ]);
  return [ours];
}

function room(jam) {
  const copy = el('button', { class: 'control jam-copy', attrs: { type: 'button', title: TEXTS.copy, 'aria-label': TEXTS.copy }, on: { click: () => writeClipboard(jam.code).then(() => notify(TEXTS.copied)) } }, [icon('copy', 16)]);
  const members = jam.members.map((member, index) => {
    const tags = [member.id === jam.host ? TEXTS.host : null, member.id === jam.you ? TEXTS.you : null].filter(Boolean);
    const row = el('li', { class: 'jam-member' }, [
      el('span', { class: 'jam-avatar', text: member.name.slice(0, 1).toUpperCase() }),
      el('span', { class: 'jam-member-name', text: member.name }),
      tags.length ? el('span', { class: 'jam-member-tag', text: tags.join(' · ') }) : null,
    ]);
    row.style.animationDelay = `${index * 50}ms`;
    return row;
  });
  const open = el('button', { class: 'fx-switch', attrs: { type: 'button', role: 'switch', 'aria-checked': String(jam.open) }, on: { click: () => setJamOpen(!jam.open) } }, [
    el('span', { class: 'fx-switch-track' }, [el('span', { class: 'fx-switch-thumb' })]),
    el('span', { class: 'fx-switch-label', text: TEXTS.open }),
  ]);
  return [
    el('div', { class: 'jam-code-card' }, [el('span', { class: 'dialog-label', text: TEXTS.codeLabel }), el('div', { class: 'jam-code-line' }, [el('span', { class: 'jam-code', text: jam.code }), copy])]),
    el('div', { class: 'jam-members-head' }, [el('span', { class: 'dialog-label', text: `${TEXTS.members} (${jam.members.length})` })]),
    el('ul', { class: 'jam-members' }, members),
    jam.isHost ? el('div', { class: 'jam-option' }, [open, el('p', { class: 'jam-note', text: TEXTS.openHint })]) : el('p', { class: 'jam-note', text: jam.open ? TEXTS.everyone : TEXTS.hostOnly }),
    el('div', { class: 'dialog-actions' }, [el('button', { class: 'dialog-button is-confirm is-danger', text: TEXTS.leave, attrs: { type: 'button' }, on: { click: leaveJam } })]),
  ];
}

function render(jam) {
  if (!overlay) return;
  const signature = jam.status === JAM_ON ? `${jam.code}|${jam.host}|${jam.open}|${jam.members.map((member) => member.id).join(',')}` : `${jam.status}|${jam.error}`;
  if (signature === overlay.signature) return;
  overlay.signature = signature;
  let content;
  if (jam.status === JAM_ON) content = room(jam);
  else if (jam.status === JAM_CONNECTING) content = [el('p', { class: 'jam-wait', attrs: { role: 'status' } }, [el('span', { class: 'jam-wait-dot' }), el('span', { text: TEXTS.connecting })])];
  else content = lobby(jam.error);
  overlay.body.replaceChildren(...content.filter(Boolean));
}

function close() {
  if (!overlay) return;
  const { node, stop, origin, release } = overlay;
  overlay = null;
  stop();
  release();
  node.classList.add('is-leaving');
  setTimeout(() => node.remove(), LEAVE_MS);
  if (origin?.isConnected) origin.focus({ preventScroll: true });
}

function open(origin) {
  if (overlay) return;
  const body = el('div', { class: 'jam-body' });
  const closeButton = el('button', { class: 'control jam-close', attrs: { type: 'button', title: TEXTS.close, 'aria-label': TEXTS.close }, on: { click: close } }, [icon('close', 16)]);
  const panel = el('div', { class: 'dialog jam-dialog', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'jam-title' } }, [
    el('div', { class: 'jam-head' }, [el('h2', { class: 'dialog-title', text: TEXTS.title, attrs: { id: 'jam-title' } }), closeButton]),
    body,
  ]);
  const node = el('div', { class: 'dialog-veil', on: { pointerdown: (event) => event.target === node && close() } }, [panel]);
  const controller = new AbortController();
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }, { capture: true, signal: controller.signal });
  overlay = { node, body, origin, signature: null, release: () => controller.abort(), stop: () => {} };
  document.body.append(node);
  overlay.stop = onJam(render);
  (panel.querySelector('.dialog-input') ?? closeButton).focus();
}

export function createJamButton() {
  const button = el('button', { class: 'control fx-button jam-button', attrs: { type: 'button', title: BUTTON_LABEL, 'aria-label': BUTTON_LABEL, 'aria-haspopup': 'dialog' } }, [icon('user', 17), el('span', { class: 'fx-button-dot' })]);
  button.addEventListener('click', () => open(button));
  onJam((jam) => button.classList.toggle('is-active', jam.status !== JAM_IDLE));
  return button;
}
