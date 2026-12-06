// Raccourcis clavier de l'app : leurs touches par défaut, celles choisies par l'utilisateur, et leur affichage.
export const SEEK_STEP_MS = 5000;

const STORAGE_KEY = 'spotirust.shortcuts';
const COMMAND = 'meta';
const SHIFT = 'shift';
const SEPARATOR = '+';
const UNBOUND = '';
// Touches laissées au système, aux menus ou à la saisie : elles ne peuvent pas devenir un raccourci.
const RESERVED_KEYS = ['Escape', 'Tab', 'Enter', 'Meta', 'Shift', 'Control', 'Alt', 'CapsLock', 'Dead', 'Unidentified'];
const RESERVED_COMBOS = ['meta+q', 'meta+w', 'meta+h', 'meta+m', 'meta+c', 'meta+v', 'meta+x', 'meta+a', 'meta+z', 'meta+r', 'meta+,'];
const KEY_LABELS = { ' ': 'Espace', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Backspace: '⌫', Delete: '⌦', [COMMAND]: '⌘', [SHIFT]: '⇧' };

export const SHORTCUTS = [
  { id: 'toggle', group: 'Lecture', label: 'Lecture ou pause', combo: ' ' },
  { id: 'seekBack', group: 'Lecture', label: 'Reculer de 5 secondes', combo: 'ArrowLeft', repeats: true },
  { id: 'seekForward', group: 'Lecture', label: 'Avancer de 5 secondes', combo: 'ArrowRight', repeats: true },
  { id: 'previous', group: 'Lecture', label: 'Titre précédent', combo: 'meta+ArrowLeft' },
  { id: 'next', group: 'Lecture', label: 'Titre suivant', combo: 'meta+ArrowRight' },
  { id: 'volumeUp', group: 'Lecture', label: 'Monter le volume', combo: 'meta+ArrowUp', repeats: true },
  { id: 'volumeDown', group: 'Lecture', label: 'Baisser le volume', combo: 'meta+ArrowDown', repeats: true },
  { id: 'like', group: 'Lecture', label: 'Aimer ou retirer le titre en cours', combo: 'meta+l' },
  { id: 'search', group: 'Navigation', label: 'Palette de commandes', combo: 'meta+k' },
  { id: 'searchQuick', group: 'Navigation', label: 'Rechercher, touche seule', combo: '/' },
];

// Raccourcis tenus par d'autres parties de l'app : affichés pour mémoire, non modifiables.
export const FIXED_SHORTCUTS = [
  { label: 'Paroles en plein écran', keys: ['F'], note: 'quand les paroles sont en grand' },
  { label: 'Fermer un menu, une fenêtre ou les paroles en grand', keys: ['Échap'] },
];

const defaults = () => Object.fromEntries(SHORTCUTS.map((shortcut) => [shortcut.id, shortcut.combo]));

function load() {
  const combos = defaults();
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {};
    for (const shortcut of SHORTCUTS) {
      if (typeof stored[shortcut.id] === 'string') combos[shortcut.id] = stored[shortcut.id];
    }
  } catch {
    localStorage.removeItem(STORAGE_KEY);
  }
  return combos;
}

let combos = load();
let byCombo = null;

function index() {
  byCombo ??= new Map(SHORTCUTS.filter((shortcut) => combos[shortcut.id] !== UNBOUND).map((shortcut) => [combos[shortcut.id], shortcut]));
  return byCombo;
}

function save() {
  byCombo = null;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(combos));
}

// Une lettre vaut la même touche avec ou sans majuscule ; ⌃ et ⌥ ne font jamais partie d'un raccourci de l'app.
export function comboOf(event) {
  if (event.ctrlKey || event.altKey || RESERVED_KEYS.includes(event.key)) return null;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const letter = key.length === 1 && key.toLowerCase() !== key.toUpperCase();
  return [event.metaKey ? COMMAND : null, event.shiftKey && (letter || key.length > 1) ? SHIFT : null, key].filter(Boolean).join(SEPARATOR);
}

export const shortcutFor = (event) => {
  const combo = comboOf(event);
  return combo === null ? null : index().get(combo) ?? null;
};

export const comboFor = (id) => combos[id];

export function keysOf(combo) {
  if (combo === UNBOUND) return [];
  // La touche « + » elle-même finit la combinaison : on ne coupe que sur les séparateurs qui la précèdent.
  const parts = combo.endsWith(SEPARATOR) ? [...combo.slice(0, -1).split(SEPARATOR).filter(Boolean), SEPARATOR] : combo.split(SEPARATOR);
  return parts.map((part) => KEY_LABELS[part] ?? (part.length === 1 ? part.toUpperCase() : part));
}

// Renvoie le raccourci qui tenait cette combinaison et vient de la perdre, s'il y en avait un.
export function assign(id, combo) {
  if (RESERVED_COMBOS.includes(combo)) throw new Error('Cette combinaison est réservée à macOS.');
  const previous = combo === UNBOUND ? null : SHORTCUTS.find((shortcut) => shortcut.id !== id && combos[shortcut.id] === combo) ?? null;
  if (previous) combos[previous.id] = UNBOUND;
  combos[id] = combo;
  save();
  return previous;
}

export const clear = (id) => assign(id, UNBOUND);

export function resetAll() {
  combos = defaults();
  byCombo = null;
  localStorage.removeItem(STORAGE_KEY);
}

export const isCustom = () => SHORTCUTS.some((shortcut) => combos[shortcut.id] !== shortcut.combo);
