import { el } from './dom.js';
import { icon } from './icons.js';

const EDGE_MARGIN = 8;
const PANEL_PADDING = 6;
const SUBMENU_OVERLAP = 4;
const ANCHOR_GAP = 10;
const HOVER_INTENT_MS = 140;
const LEAVE_MS = 140;
const ICON_ITEM = 16;
const ICON_TRAIL = 14;
const NOTICE_DURATION_MS = 2400;
const NOTICE_LEAVE_MS = 240;
const UNDO_DURATION_MS = 5000;
const LOADING_ITEMS = [{ label: 'Chargement…', disabled: true }];
const FAILED_ITEMS = [{ label: 'Chargement impossible', disabled: true }];
const DIALOG_LEAVE_MS = 160;
const CANCEL_LABEL = 'Annuler';

// Panneaux ouverts, du menu racine au sous-menu le plus profond.
const stack = [];
let session = null;
let hoverTimer = null;
let dialog = null;
const itemOf = new WeakMap();

const isOpen = (node) => stack.some((entry) => entry.node === node);
const depthOf = (row) => stack.findIndex((entry) => entry.node === row.parentNode);
const rowsOf = (node) => [...node.querySelectorAll('.menu-item:not([hidden])')];
const fold = (text) => String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));

// « locate » reçoit la taille du panneau et renvoie sa position voulue ; elle est ensuite ramenée dans la fenêtre.
function place(node, locate) {
  // Mesuré dans le coin : collé au bord droit, un panneau fixe se tasse et fausse sa propre largeur.
  node.style.left = '0';
  node.style.top = '0';
  const width = node.offsetWidth;
  const height = node.offsetHeight;
  const { left, top, origin } = locate(width, height);
  node.style.left = `${Math.round(clamp(left, EDGE_MARGIN, window.innerWidth - width - EDGE_MARGIN))}px`;
  node.style.top = `${Math.round(clamp(top, EDGE_MARGIN, window.innerHeight - height - EDGE_MARGIN))}px`;
  node.style.setProperty('--menu-origin', origin);
}

function placeAtPoint(node, { x, y }) {
  place(node, (width, height) => {
    const flipX = x + width > window.innerWidth - EDGE_MARGIN;
    const flipY = y + height > window.innerHeight - EDGE_MARGIN;
    return { left: flipX ? x - width : x, top: flipY ? y - height : y, origin: `${flipX ? '100%' : '0'} ${flipY ? '100%' : '0'}` };
  });
}

// Positions de mise en page plutôt que rectangles à l'écran : l'animation d'entrée du parent décalerait la mesure.
function placeBeside(node, row) {
  const parent = row.parentNode;
  const top = parent.offsetTop + row.offsetTop - parent.scrollTop - PANEL_PADDING;
  const right = parent.offsetLeft + parent.offsetWidth - SUBMENU_OVERLAP;
  place(node, (width) => {
    const flipX = right + width > window.innerWidth - EDGE_MARGIN;
    return { left: flipX ? parent.offsetLeft + SUBMENU_OVERLAP - width : right, top, origin: `${flipX ? '100%' : '0'} 0` };
  });
}

// Au-dessus ou au-dessous de l'ancre selon « below », de l'autre côté si la place manque.
function placeByAnchor(node, anchor, below) {
  const box = anchor.getBoundingClientRect();
  place(node, (width, height) => {
    const over = box.top - ANCHOR_GAP - height;
    const under = box.bottom + ANCHOR_GAP;
    const fitsOver = over >= EDGE_MARGIN;
    const fitsUnder = under + height <= window.innerHeight - EDGE_MARGIN;
    const goesUnder = below ? fitsUnder || !fitsOver : !fitsOver;
    return { left: box.left + (box.width - width) / 2, top: goesUnder ? under : over, origin: `50% ${goesUnder ? '0' : '100%'}` };
  });
}

function trailing(item) {
  const key = item.shortcut ? el('kbd', { class: 'menu-key', text: item.shortcut }) : null;
  if (item.children) return el('span', { class: 'menu-trail' }, [key, icon('chevron', ICON_TRAIL)]);
  if (item.checked) return el('span', { class: 'menu-trail is-check' }, [icon('check', ICON_TRAIL)]);
  return key && el('span', { class: 'menu-trail' }, [key]);
}

function paint(row, item) {
  row.replaceChildren(...[
    item.thumb ? el('span', { class: 'menu-icon is-thumb' }, [item.thumb()]) : el('span', { class: 'menu-icon' }, item.icon ? [icon(item.icon, ICON_ITEM)] : []),
    el('span', { class: 'menu-label', text: item.label }),
    trailing(item),
  ].filter(Boolean));
  row.setAttribute('aria-disabled', String(Boolean(item.disabled)));
  if (item.checked !== undefined) row.setAttribute('aria-checked', String(item.checked));
}

function revise(row, item, patch) {
  if (!patch || !row.isConnected) return;
  Object.assign(item, patch);
  paint(row, item);
}

function trim(length) {
  while (stack.length > length) {
    const { node, parentRow } = stack.pop();
    parentRow?.setAttribute('aria-expanded', 'false');
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), LEAVE_MS);
  }
}

function focusFirst(node) {
  (rowsOf(node)[0] ?? node).focus({ preventScroll: true });
}

function openSubmenu(row, item, { focus = false } = {}) {
  const depth = depthOf(row);
  if (depth < 0) return;
  if (stack[depth + 1]?.parentRow !== row) {
    trim(depth + 1);
    row.setAttribute('aria-expanded', 'true');
    const ready = Array.isArray(item.children);
    const node = mount(ready ? item.children : LOADING_ITEMS, { label: item.label, parentRow: row });
    placeBeside(node, row);
    if (!ready) {
      item.children().catch(() => FAILED_ITEMS).then((items) => {
        if (!isOpen(node)) return;
        const hadFocus = node.contains(document.activeElement);
        fill(node, items);
        placeBeside(node, row);
        if (hadFocus) focusFirst(node);
      });
    }
  }
  if (focus) focusFirst(stack[depth + 1].node);
}

function closeSubmenu() {
  const { parentRow } = stack.at(-1);
  trim(stack.length - 1);
  parentRow.focus({ preventScroll: true });
}

async function activate(row, item) {
  if (item.disabled || item.busy) return;
  if (item.children) {
    openSubmenu(row, item, { focus: true });
    return;
  }
  if (!item.keepOpen) {
    closeMenus();
    item.onSelect?.();
    return;
  }
  item.busy = true;
  row.classList.add('is-busy');
  try {
    revise(row, item, await item.onSelect());
  } finally {
    item.busy = false;
    row.classList.remove('is-busy');
  }
}

// Le survol attend un court instant avant d'ouvrir ou de fermer un sous-menu : le pointeur peut ainsi le rejoindre en diagonale.
function hoverRow(row, item) {
  row.focus({ preventScroll: true });
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    const depth = depthOf(row);
    if (depth < 0) return;
    if (item.children && !item.disabled) openSubmenu(row, item);
    else trim(depth + 1);
  }, HOVER_INTENT_MS);
}

function leaveRow(row) {
  if (document.activeElement === row && row.getAttribute('aria-expanded') !== 'true') row.parentNode.focus({ preventScroll: true });
}

function buildRow(item, index) {
  const row = el('button', {
    class: 'menu-item',
    attrs: {
      type: 'button',
      role: item.checked === undefined ? 'menuitem' : 'menuitemcheckbox',
      tabindex: '-1',
      'aria-haspopup': item.children ? 'menu' : null,
      'aria-expanded': item.children ? 'false' : null,
    },
    on: { click: () => activate(row, item), pointerenter: () => hoverRow(row, item), pointerleave: () => leaveRow(row) },
  });
  row.style.setProperty('--i', index);
  itemOf.set(row, item);
  if (item.shortcut) row.setAttribute('aria-keyshortcuts', item.shortcut);
  paint(row, item);
  if (item.refresh) item.refresh().then((patch) => revise(row, item, patch));
  return row;
}

// Champ de recherche : filtre les entrées marquées « searchable » du même menu, par leur libellé.
function searchEntry(item) {
  const input = el('input', { class: 'menu-search-input', attrs: { type: 'search', placeholder: item.search, 'aria-label': item.search, autocomplete: 'off', spellcheck: 'false' } });
  input.addEventListener('input', () => {
    const query = fold(input.value.trim());
    const menu = input.closest('.menu');
    for (const row of menu.querySelectorAll('.menu-item')) {
      const entry = itemOf.get(row);
      if (entry?.searchable) row.hidden = Boolean(query) && !fold(entry.label).includes(query);
    }
    menu.classList.toggle('is-searching', Boolean(query));
  });
  return el('label', { class: 'menu-search' }, [icon('search', ICON_ITEM), input]);
}

function buildEntry(item, index) {
  if (item.search) return searchEntry(item);
  if (item.separator) return el('div', { class: 'menu-separator', attrs: { role: 'separator' } });
  if (item.heading) return el('div', { class: 'menu-heading', text: item.heading, attrs: { role: 'presentation' } });
  return buildRow(item, index);
}

function fill(node, items) {
  node.replaceChildren(...items.map(buildEntry));
}

function mount(items, { label, parentRow = null }) {
  const node = el('div', {
    class: 'menu',
    attrs: { role: 'menu', 'aria-label': label, tabindex: '-1' },
    on: { pointerenter: () => clearTimeout(hoverTimer) },
  });
  fill(node, items);
  document.body.append(node);
  stack.push({ node, parentRow });
  return node;
}

const KEY_HANDLERS = new Map([
  ['ArrowDown', (rows, index) => rows.at((index + 1) % rows.length)?.focus()],
  ['ArrowUp', (rows, index) => rows.at(index <= 0 ? -1 : index - 1)?.focus()],
  ['Home', (rows) => rows.at(0)?.focus()],
  ['End', (rows) => rows.at(-1)?.focus()],
  ['ArrowRight', (rows, index) => {
    if (rows[index]?.hasAttribute('aria-haspopup')) rows[index].click();
  }],
  ['ArrowLeft', () => {
    if (stack.length > 1) closeSubmenu();
  }],
  ['Escape', () => (stack.length > 1 ? closeSubmenu() : closeMenus())],
  ['Tab', () => closeMenus()],
]);

// Lettre affichée à droite d'une entrée : cherchée du sous-menu ouvert vers le menu racine.
function shortcutRow(event) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1) return null;
  const letter = event.key.toUpperCase();
  for (const { node } of [...stack].reverse()) {
    const row = rowsOf(node).find((candidate) => itemOf.get(candidate)?.shortcut === letter);
    if (row) return row;
  }
  return null;
}

// Dans le champ de recherche, les lettres s'écrivent : seules les flèches, Entrée et Échap gardent leur rôle de menu.
function onSearchKey(event) {
  const rows = rowsOf(event.target.closest('.menu'));
  if (event.key === 'ArrowDown' || event.key === 'Enter') {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'ArrowDown') rows[0]?.focus();
    else if (rows[0]) rows[0].click();
  } else if (event.key === 'Escape') {
    event.stopPropagation();
    closeMenus();
  }
}

function onKey(event) {
  if (event.target instanceof HTMLInputElement && event.target.classList.contains('menu-search-input')) {
    onSearchKey(event);
    return;
  }
  const handler = KEY_HANDLERS.get(event.key);
  const row = handler ? null : shortcutRow(event);
  if (row) {
    event.preventDefault();
    event.stopPropagation();
    trim(depthOf(row) + 1);
    activate(row, itemOf.get(row));
    return;
  }
  if (!handler) return;
  event.preventDefault();
  event.stopPropagation();
  const rows = rowsOf(stack.at(-1).node);
  handler(rows, rows.indexOf(document.activeElement));
}

function watchDismissal(anchor) {
  const controller = new AbortController();
  const inside = (target) => target instanceof Node && stack.some((entry) => entry.node.contains(target));
  const dismiss = () => closeMenus();
  const capture = { capture: true, signal: controller.signal };
  document.addEventListener('pointerdown', (event) => {
    if (!inside(event.target) && !anchor?.contains(event.target)) closeMenus();
  }, capture);
  // Seul un défilement voulu ferme le menu : les paroles et les listes défilent toutes seules pendant la lecture.
  document.addEventListener('wheel', (event) => {
    if (!inside(event.target)) closeMenus();
  }, { ...capture, passive: true });
  document.addEventListener('contextmenu', (event) => {
    if (inside(event.target)) event.preventDefault();
  }, capture);
  document.addEventListener('keydown', onKey, capture);
  window.addEventListener('resize', dismiss, { signal: controller.signal });
  window.addEventListener('blur', dismiss, { signal: controller.signal });
  return () => controller.abort();
}

export function isMenuAnchoredTo(anchor) {
  return session?.anchor === anchor;
}

export function closeMenus({ refocus = true } = {}) {
  if (!session) return;
  const { anchor, origin, release } = session;
  session = null;
  clearTimeout(hoverTimer);
  trim(0);
  release();
  anchor?.setAttribute('aria-expanded', 'false');
  if (refocus && origin?.isConnected && origin !== document.body) origin.focus({ preventScroll: true });
}

export const isOverlayOpen = () => session !== null || dialog !== null;

// Entrées : { label, icon, shortcut, disabled, checked, onSelect, keepOpen, children, refresh }, { separator: true } ou { heading }.
// « children » est une liste ou une fonction asynchrone ; « refresh » et un « onSelect » gardé ouvert renvoient un correctif d'état.
// « shortcut » est une lettre majuscule, active tant que le menu est ouvert.
export function openMenu(items, { label, point = null, anchor = null, origin = null, below = false }) {
  closeMenus({ refocus: false });
  session = { anchor, origin: origin ?? anchor ?? document.activeElement, release: watchDismissal(anchor) };
  const node = mount(items, { label });
  if (anchor) {
    anchor.setAttribute('aria-expanded', 'true');
    placeByAnchor(node, anchor, below);
  } else {
    placeAtPoint(node, point);
  }
  (node.querySelector('.menu-search-input') ?? node).focus({ preventScroll: true });
}

export function notify(text) {
  document.querySelector('.menu-notice')?.remove();
  const node = el('div', { class: 'menu-notice', attrs: { role: 'status' } }, [
    el('div', { class: 'menu-notice-pill' }, [icon('check', ICON_ITEM), el('span', { class: 'menu-notice-text', text })]),
  ]);
  document.body.append(node);
  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), NOTICE_LEAVE_MS);
  }, NOTICE_DURATION_MS);
}

// Toast en bas à droite avec un bouton « Annuler », affiché le temps de revenir sur un geste.
export function notifyUndo(text, onUndo) {
  document.querySelector('.undo-toast')?.remove();
  let timer = null;
  const leave = () => {
    clearTimeout(timer);
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), NOTICE_LEAVE_MS);
  };
  const undo = el('button', { class: 'undo-toast-action', text: 'Annuler', attrs: { type: 'button' }, on: { click: () => {
    leave();
    onUndo();
  } } });
  const node = el('div', { class: 'undo-toast', attrs: { role: 'status' } }, [el('span', { class: 'undo-toast-text', text }), undo, el('i', { class: 'undo-toast-time' })]);
  node.style.setProperty('--undo-ms', `${UNDO_DURATION_MS}ms`);
  document.body.append(node);
  timer = setTimeout(leave, UNDO_DURATION_MS);
}

function dialogField(field) {
  const input = el(field.multiline ? 'textarea' : 'input', {
    class: 'dialog-input',
    attrs: { name: field.name, maxlength: field.maxLength, rows: field.multiline ? '3' : null, type: field.multiline ? null : field.secret ? 'password' : 'text', spellcheck: 'false', autocomplete: 'off', required: field.required },
  });
  input.value = field.value ?? '';
  return el('label', { class: 'dialog-field' }, [el('span', { class: 'dialog-label', text: field.label }), input]);
}

function closeDialog(result) {
  if (!dialog) return;
  const { node, origin, resolve, release } = dialog;
  dialog = null;
  release();
  node.classList.add('is-leaving');
  setTimeout(() => node.remove(), DIALOG_LEAVE_MS);
  if (origin?.isConnected && origin !== document.body) origin.focus({ preventScroll: true });
  resolve(result);
}

function trapDialogKeys(event, form) {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeDialog(null);
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = [...form.querySelectorAll('input, textarea, button')].filter((node) => !node.disabled);
  const edge = event.shiftKey ? focusable[0] : focusable.at(-1);
  if (document.activeElement !== edge && form.contains(document.activeElement)) return;
  event.preventDefault();
  (event.shiftKey ? focusable.at(-1) : focusable[0]).focus();
}

// Fenêtre modale : résout avec les valeurs des champs (objet vide s'il n'y en a pas), ou null si elle est annulée.
// « body » est un contenu libre, placé avant les boutons, pour les dialogues qui ne se résument pas à des champs de texte.
// « focusCancel » : dialogue ouvert sans clic, un appui sur Espace ou Entrée destiné à l'app ne doit rien valider.
// window.prompt et window.confirm ne sont pas fiables dans la vue web de l'app.
export function openDialog({ title, message = null, fields = [], body = null, confirmLabel, cancelLabel = CANCEL_LABEL, danger = false, focusCancel = false }) {
  closeMenus({ refocus: false });
  closeDialog(null);
  return new Promise((resolve) => {
    const origin = document.activeElement;
    const heading = el('h2', { class: 'dialog-title', text: title, attrs: { id: 'dialog-title' } });
    const form = el('form', { class: 'dialog', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dialog-title', novalidate: true } }, [
      heading,
      message ? el('p', { class: 'dialog-message', text: message }) : null,
      ...fields.map(dialogField),
      body,
      el('div', { class: 'dialog-actions' }, [
        cancelLabel === null ? null : el('button', { class: 'dialog-button', text: cancelLabel, attrs: { type: 'button' }, on: { click: () => closeDialog(null) } }),
        el('button', { class: danger ? 'dialog-button is-confirm is-danger' : 'dialog-button is-confirm', text: confirmLabel, attrs: { type: 'submit' } }),
      ]),
    ]);
    const node = el('div', { class: 'dialog-veil', on: { pointerdown: (event) => event.target === node && closeDialog(null) } }, [form]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = Object.fromEntries(fields.map((field) => [field.name, form.elements[field.name].value.trim()]));
      const missing = fields.find((field) => field.required && !values[field.name]);
      if (missing) form.elements[missing.name].focus();
      else closeDialog(values);
    });
    const controller = new AbortController();
    document.addEventListener('keydown', (event) => trapDialogKeys(event, form), { capture: true, signal: controller.signal });
    dialog = { node, origin, resolve, release: () => controller.abort() };
    document.body.append(node);
    const first = form.querySelector('.dialog-input') ?? form.querySelector(focusCancel ? '.dialog-button:not(.is-confirm)' : '.is-confirm');
    first.focus();
    if (first.select) first.select();
  });
}
