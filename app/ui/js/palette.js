// Palette de commandes (⌘K) : pages, actions de lecture, playlists et recherche Spotify, tout au clavier.
import { el } from './dom.js';
import { icon } from './icons.js';
import * as player from './player.js';
import { cycleShuffle } from './smart-shuffle.js';
import { loadPlaylists } from './library.js';
import { closeMenus } from './menu.js';
import { log } from './bridge.js';

const RESULTS_MAX = 9;
const LEAVE_MS = 160;

const plain = (text) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

function commands(router) {
  const go = (route) => () => router.navigate(route);
  return [
    { label: 'Lecture ou pause', hint: 'Lecture', icon: 'play', run: () => player.toggle() },
    { label: 'Titre suivant', hint: 'Lecture', icon: 'next', run: () => player.next() },
    { label: 'Titre précédent', hint: 'Lecture', icon: 'previous', run: () => player.previous() },
    { label: 'Aléatoire', hint: 'Lecture', icon: 'shuffle', run: cycleShuffle },
    { label: 'Aimer le titre en cours', hint: 'Lecture', icon: 'heartFilled', run: () => router.menus.toggleLiked(player.getState().track) },
    { label: 'Accueil', hint: 'Aller à', icon: 'home', run: go({ name: 'home' }) },
    { label: 'Titres likés', hint: 'Aller à', icon: 'heartFilled', run: go({ name: 'liked' }) },
    { label: 'Playlists', hint: 'Aller à', icon: 'list', run: go({ name: 'playlists' }) },
    { label: 'Albums', hint: 'Aller à', icon: 'disc', run: go({ name: 'albums' }) },
    { label: 'Artistes suivis', hint: 'Aller à', icon: 'user', run: go({ name: 'artists' }) },
    { label: 'Vos épisodes', hint: 'Aller à', icon: 'podcast', run: go({ name: 'episodes' }) },
    { label: 'Contenu récent', hint: 'Aller à', icon: 'refresh', run: go({ name: 'recent' }) },
    { label: 'Archives', hint: 'Aller à', icon: 'archive', run: go({ name: 'archives' }) },
    { label: 'Statistiques d’écoute', hint: 'Aller à', icon: 'chart', run: go({ name: 'stats' }) },
    { label: 'Rétrospective', hint: 'Aller à', icon: 'sparkle', run: go({ name: 'retro' }) },
    { label: 'Profil', hint: 'Aller à', icon: 'user', run: go({ name: 'profile' }) },
    { label: 'Paramètres', hint: 'Aller à', icon: 'sliders', run: go({ name: 'settings' }) },
    { label: 'Nouvelle playlist', hint: 'Créer', icon: 'playlistAdd', run: () => router.menus.createPlaylist() },
    { label: 'Playlist intelligente', hint: 'Créer', icon: 'sparkle', run: () => router.menus.createSmart(false) },
    { label: 'Titres oubliés', hint: 'Créer', icon: 'reset', run: () => router.menus.createSmart(true) },
    { label: 'Nouveautés du jour', hint: 'Créer', icon: 'sparkle', run: () => router.menus.buildMix('releases') },
    { label: 'Découvertes du jour', hint: 'Créer', icon: 'radio', run: () => router.menus.buildMix('discover') },
  ];
}

// Tous les mots tapés doivent apparaître ; un libellé qui commence par la saisie passe devant.
function rank(entries, query) {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return entries.slice(0, RESULTS_MAX);
  const scored = [];
  for (const entry of entries) {
    const label = plain(entry.label);
    if (!words.every((word) => label.includes(word))) continue;
    scored.push({ entry, score: (label.startsWith(words[0]) ? 0 : 1) + (entry.hint === 'Playlist' ? 0.5 : 0) });
  }
  return scored.sort((first, second) => first.score - second.score).slice(0, RESULTS_MAX).map((item) => item.entry);
}

let open = null;

export const isPaletteOpen = () => open !== null;

export function openPalette(router) {
  if (open) {
    open.input.focus();
    return;
  }
  closeMenus({ refocus: false });
  const origin = document.activeElement;
  const input = el('input', { class: 'palette-input', attrs: { type: 'text', placeholder: 'Aller à, lancer, chercher…', 'aria-label': 'Commande ou recherche', spellcheck: 'false', autocomplete: 'off', role: 'combobox', 'aria-controls': 'palette-list', 'aria-expanded': 'true' } });
  const list = el('div', { class: 'palette-list', attrs: { id: 'palette-list', role: 'listbox' } });
  const box = el('div', { class: 'palette', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Palette de commandes' } }, [
    el('div', { class: 'palette-field' }, [icon('search', 18), input]),
    list,
  ]);
  const veil = el('div', { class: 'palette-veil', on: { pointerdown: (event) => event.target === veil && close() } }, [box]);
  let entries = commands(router);
  let shown = [];
  let active = 0;

  function close() {
    if (!open) return;
    open = null;
    veil.classList.add('is-leaving');
    setTimeout(() => veil.remove(), LEAVE_MS);
    if (origin?.isConnected && origin !== document.body) origin.focus({ preventScroll: true });
  }

  function run(entry) {
    close();
    Promise.resolve(entry.run()).catch((error) => log(`palette : « ${entry.hint} » en échec (${error.status ?? error.name})`));
  }

  function paint() {
    const query = input.value.trim();
    shown = rank(entries, query);
    if (query) shown.push({ label: `Rechercher « ${query} » sur Spotify`, hint: 'Recherche', icon: 'search', run: () => router.navigate({ name: 'search', query }) });
    active = Math.min(active, Math.max(0, shown.length - 1));
    list.replaceChildren(...shown.map((entry, index) => {
      const row = el('div', { class: index === active ? 'palette-row is-active' : 'palette-row', attrs: { role: 'option', 'aria-selected': String(index === active), id: `palette-${index}` }, on: {
        pointermove: () => {
          if (active === index) return;
          active = index;
          highlight();
        },
        click: () => run(entry),
      } }, [icon(entry.icon, 16), el('span', { class: 'palette-label', text: entry.label }), el('span', { class: 'palette-hint', text: entry.hint })]);
      row.style.setProperty('--i', index);
      return row;
    }));
    input.setAttribute('aria-activedescendant', shown.length ? `palette-${active}` : '');
  }

  function highlight() {
    [...list.children].forEach((row, index) => {
      row.classList.toggle('is-active', index === active);
      row.setAttribute('aria-selected', String(index === active));
    });
    list.children[active]?.scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', `palette-${active}`);
  }

  input.addEventListener('input', () => {
    active = 0;
    paint();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!shown.length) return;
      active = (active + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
      highlight();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (shown[active]) run(shown[active]);
    }
  });

  open = { input };
  document.body.append(veil);
  paint();
  input.focus();
  loadPlaylists().then((playlists) => {
    if (!open) return;
    entries = [...entries, ...playlists.filter((playlist) => playlist?.id && playlist.name).map((playlist) => ({ label: playlist.name, hint: 'Playlist', icon: 'list', run: () => router.navigate({ name: 'playlist', id: playlist.id }) }))];
    paint();
  }, (error) => log(`palette : playlists indisponibles (${error.status ?? error.name})`));
}
