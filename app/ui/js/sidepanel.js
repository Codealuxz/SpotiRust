import { openCoverViewer } from './cover-viewer.js';
import { get, put } from './api.js';
import { REWIND_SOURCE_URI } from './library.js';
import { outputChanged } from './output-eq.js';
import { log, send, request } from './bridge.js';
import { createScale } from './scale.js';
import { el, cover, fuse, pickImage, blurredCover, formatDuration, artistNames, artistLinks } from './dom.js';
import { icon, logo } from './icons.js';
import { spotiRustDevices, onSpotiRustDevices } from './account-sync.js';
import * as player from './player.js';
import { onQueueChange, isLiked, showSaved, onLikedChange } from './actions.js';
import { createLyricsPane, lyricsAvailable } from './lyrics.js';
import { isOverlayOpen, openMenu, closeMenus, isMenuAnchoredTo, notify } from './menu.js';
import { watchPulse } from './fx.js';
import { isRecommended, paintRecoTitle } from './smart-shuffle.js';
import { readStagePrefs, textScaleOf, BACKDROP_COVER } from './stage-prefs.js';

const STORAGE_KEY = 'spotirust.sidepanel';
const TABS = ['now', 'queue', 'lyrics', 'devices'];
const HANDLE_LABEL = 'Afficher le panneau';
const DEFAULT_TAB = 'now';
const CARD_SPARK = 21;
const TAB_LABELS = { now: 'En cours', queue: 'À suivre', lyrics: 'Paroles', devices: 'Appareils' };

const PATH_PLAYER = '/v1/me/player';
const PATH_QUEUE = '/v1/me/player/queue';
const PATH_DEVICES = '/v1/me/player/devices';
const OFFSET_REFUSED = [400, 404];

const QUEUE_MIN_INTERVAL_MS = 2000;
const QUEUE_SETTLE_MS = 600;
const QUEUE_SLIDE_MS = 360;
const QUEUE_SLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
// Spotify ne sait ni retirer ni déplacer un titre de sa file : l'ordre voulu est rejoué comme une liste, une fois les gestes terminés.
const QUEUE_APPLY_DELAY_MS = 900;
const QUEUE_HOLD_AFTER_MS = 2500;
const QUEUE_DRAG_START_PX = 6;
const QUEUE_REMOVE_LABEL = 'Retirer de la file';
const QUEUE_EDIT_ERROR = 'La file n’a pas pu être modifiée.';
const DEVICES_POLL_MS = 15000;
const LYRICS_TICK_MS = 250;
const TRANSFER_SETTLE_MS = 900;
const STAGE_LEAVE_MS = 260;
const TITLE_SWAP_MS = 220;
const PEEK_FOCUS_RATIO = 0.5;
const STAGE_FOCUS_RATIO = 0.42;

const COVER_NOW = 288;
const COVER_STAGE = 640;
// Le fond est réduit à 8 px avant d'être flouté : la plus petite pochette suffit.
const BACKDROP_SIZE = 64;
const COVER_ROW = 36;
const ICON_CONTROL = 17;
const ICON_SMALL = 15;
const ICON_DEVICE = 19;
const ICON_EMPTY = 40;
const ICON_PLACEHOLDER = 64;
const SKELETON_ROWS = 4;
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const EXPAND_PATHS = ['M4 9V4h5', 'M15 4h5v5', 'M20 15v5h-5', 'M9 20H4v-5'];

const PANEL_LABEL = 'Lecture en cours, file d’attente, paroles et appareils';
const CLOSE_LABEL = 'Fermer le panneau';
const BACK_LABEL = 'Revenir à la lecture en cours';
const HOME_TAB = 'now';
const QUEUE_BUTTON_LABEL = 'File d’attente';
const LYRICS_BUTTON_LABEL = 'Paroles';
const DEVICES_BUTTON_LABEL = 'Appareils';
const DEVICES_REMOTE_LABEL = 'Appareils (lecture sur un autre appareil)';
const IDLE_TITLE = 'Rien en lecture';
const IDLE_TEXT = 'Lance un titre : sa pochette, ses artistes et son album s’affichent ici.';
const CONTEXT_LABEL = 'Lecture depuis';
const REMOTE_LABEL = 'Écoute sur';
const RESUME_LABEL = 'Reprendre ici';
const QUEUE_CURRENT_LABEL = 'En lecture';
const QUEUE_NEXT_LABEL = 'À suivre';
const QUEUE_EMPTY_TITLE = 'File vide';
const QUEUE_EMPTY_TEXT = 'Lance un album ou une playlist : les prochains titres apparaîtront ici.';
const QUEUE_NOTHING_NEXT = 'Rien après ce titre.';
const QUEUE_ERROR = 'File d’attente indisponible pour le moment.';
const DEVICES_SEARCHING = 'Recherche';
const OUTPUT_HEADING = 'Sortie audio du Mac';
const OUTPUT_ERROR = 'Impossible de passer sur cette sortie.';
// Une sortie dont on ne devine pas le type garde le câble : c'est le cas le plus fréquent (prise jack, USB).
const OUTPUT_KINDS = {
  computer: { icon: 'computer', label: 'Haut-parleurs intégrés' },
  headphones: { icon: 'headphones', label: 'Casque' },
  earbuds: { icon: 'earbuds', label: 'Écouteurs' },
  speaker: { icon: 'speaker', label: 'Enceinte' },
  display: { icon: 'tv', label: 'Écran' },
  wired: { icon: 'cable', label: 'Sortie filaire' },
};
const outputKind = (kind) => OUTPUT_KINDS[kind] ?? OUTPUT_KINDS.wired;
const DEVICES_ERROR = 'Liste des appareils indisponible pour le moment.';
const DEVICES_EMPTY_TITLE = 'Aucun appareil';
const DEVICES_EMPTY_TEXT = 'Ouvre Spotify sur l’appareil voulu (téléphone, enceinte, téléviseur) : il apparaîtra ici.';
const REFRESH_LABEL = 'Actualiser';
const THIS_COMPUTER = 'Cet ordinateur';
const STATUS_CONNECTING = 'Connexion…';
const STATUS_RESTRICTED = 'Non pilotable depuis cette app';
const STATUS_ACTIVE = 'Lecture sur cet appareil';
const STATUS_PLAYING = 'En lecture';
const STATUS_PAUSED = 'En pause';
const STATUS_OPEN = 'SpotiRust ouvert';
const SPOTIRUST_LABEL = 'Appareil SpotiRust';
const TRANSFER_ERROR = 'Impossible de basculer la lecture sur cet appareil.';
const PEEK_LABEL = 'Paroles';
const EXPAND_LABEL = 'Paroles en plein écran';
const SOLO_LABEL = 'Plein écran';
// Pulsation du fond : poids des graves, médiums et aigus, montée franche puis retombée douce.
const PULSE_WEIGHTS = [4, 3, 2.2];
const PULSE_DECAY = 0.82;
// Part de l'assombrissement que la pulsation peut lever quand l'intensité est au maximum.
const PULSE_DEPTH_MAX = 0.84;
const STAGE_LABEL = 'Paroles en plein écran';
const STAGE_CLOSE_LABEL = 'Fermer les paroles';
const ABOUT_LABEL = 'À propos de l’artiste';
const ABOUT_PHOTO = 288;
const ABOUT_GENRES = 3;
const STAGE_PREVIOUS_LABEL = 'Titre précédent';
const STAGE_NEXT_LABEL = 'Titre suivant';
const STAGE_VOLUME_LABEL = 'Volume';
const STAGE_VOLUME_ICON = 18;
const STAGE_VOLUME_STEP = 0.05;
const STAGE_PLAY_LABEL = 'Lecture';
const STAGE_PAUSE_LABEL = 'Pause';
const ICON_STAGE_PLAY = 30;
const ICON_STAGE_SKIP = 24;
const FULLSCREEN_ON_LABEL = 'Plein écran';
const FULLSCREEN_OFF_LABEL = 'Quitter le plein écran';
const FULLSCREEN_KEY = 'f';
const MORE_LABEL = 'Plus d’actions';
const MORE_ICON = 18;
const CARD_SAVE_ICON = 28;

const DEFAULT_DEVICE_KIND = { icon: 'speaker', label: 'Appareil audio' };
const DEVICE_KINDS = new Map([
  ['computer', { icon: 'computer', label: 'Ordinateur' }],
  ['smartphone', { icon: 'smartphone', label: 'Téléphone' }],
  ['tablet', { icon: 'smartphone', label: 'Tablette' }],
  ['speaker', { icon: 'speaker', label: 'Enceinte' }],
  ['tv', { icon: 'tv', label: 'Téléviseur' }],
  ['castvideo', { icon: 'tv', label: 'Téléviseur' }],
  ['gameconsole', { icon: 'tv', label: 'Console' }],
]);

const idFromUri = (uri) => (typeof uri === 'string' ? uri.split(':')[2] ?? null : null);
const statusOf = (error) => error?.status ?? 'sans statut';
const isTrack = (item) => item?.type === 'track' && typeof item.uri === 'string';
const deviceKind = (type) => DEVICE_KINDS.get(String(type ?? '').toLowerCase()) ?? DEFAULT_DEVICE_KIND;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function readStored() {
  const fallback = { open: false, tab: DEFAULT_TAB };
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (!parsed || typeof parsed !== 'object') return fallback;
    return { open: parsed.open === true, tab: TABS.includes(parsed.tab) ? parsed.tab : DEFAULT_TAB };
  } catch (error) {
    log(`panneau : préférences illisibles (${error.name})`);
    return fallback;
  }
}

function emptyState(iconNode, title, text) {
  return el('div', { class: 'side-empty' }, [iconNode, el('h2', { class: 'side-empty-title', text: title }), el('p', { class: 'side-empty-text', text })]);
}

function skeleton() {
  const row = () => el('div', { class: 'side-skeleton-row' }, [el('i'), el('span')]);
  return el('div', { class: 'side-skeleton', attrs: { 'aria-hidden': 'true' } }, Array.from({ length: SKELETON_ROWS }, row));
}

const note = (text) => el('p', { class: 'side-note', text, attrs: { role: 'status' } });
const bars = () => el('span', { class: 'bars side-bars' }, [el('i'), el('i'), el('i')]);

function toggleButton(iconName, label, onClick) {
  return el('button', {
    class: 'control side-toggle',
    attrs: { title: label, 'aria-label': label, 'aria-pressed': 'false' },
    on: { click: onClick },
  }, [icon(iconName, ICON_CONTROL)]);
}


function largeCover(images, label) {
  const frame = cover(images, COVER_NOW, 'cover side-now-cover');
  if (!frame.firstChild) {
    frame.classList.add('is-placeholder');
    frame.append(icon('disc', ICON_PLACEHOLDER));
    return frame;
  }
  const open = () => openCoverViewer(images, label, frame);
  frame.classList.add('is-zoomable');
  frame.setAttribute('role', 'button');
  frame.setAttribute('tabindex', '0');
  frame.setAttribute('aria-label', 'Agrandir la pochette');
  frame.addEventListener('click', open);
  frame.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    open();
  });
  return frame;
}

// Le « + » de la carte en cours suit l'état du titre, d'où qu'il soit aimé ou retiré.
let cardSave = null;
onLikedChange(({ uri, liked }) => {
  if (cardSave && (uri === cardSave.track.uri || uri === cardSave.track.linkedUri)) showSaved(cardSave.button, liked);
});

function recoTitle(track) {
  const title = el('h2', { class: 'side-now-title' });
  paintRecoTitle(title, track.name, isRecommended(track.uri), CARD_SPARK);
  return title;
}

function trackCard(track, router) {
  const albumId = idFromUri(track.album?.uri);
  const album = track.album?.name && (albumId
    ? el('button', { class: 'link', text: track.album.name, on: { click: () => router.navigate({ name: 'album', id: albumId }) } })
    : el('span', { text: track.album.name }));
  const more = el('button', { class: 'side-now-more', attrs: { type: 'button', title: MORE_LABEL, 'aria-label': MORE_LABEL }, on: { click: (event) => {
    event.stopPropagation();
    router.menus.openFor(more, 'track', track);
  } } }, [icon('more', MORE_ICON)]);
  const save = router.menus.saveButton(track, { className: 'side-now-save', size: CARD_SAVE_ICON });
  const card = el('article', { class: 'side-now-card' }, [
    el('div', { class: 'side-now-art' }, [
      el('div', { class: 'side-now-glow', attrs: { 'aria-hidden': 'true' } }, backdropImage(track.album?.images)),
      largeCover(track.album?.images, track.album?.name ?? track.name),
      more,
    ]),
    el('div', { class: 'side-now-head' }, [
      el('div', { class: 'side-now-text' }, [
        recoTitle(track),
        el('div', { class: 'side-now-artists' }, artistLinks(track.artists, (id) => router.navigate({ name: 'artist', id }))),
        album ? el('div', { class: 'side-now-album' }, [album]) : null,
      ]),
      save,
    ]),
  ]);
  router.menus.track(card, track);
  cardSave = { track, button: save };
  isLiked(track.uri).then((liked) => {
    if (cardSave?.button === save && !save.dataset.busy) showSaved(save, liked);
  }, (error) => log(`panneau : état du like indisponible (${error.status ?? error.name})`));
  return card;
}

function idleCard() {
  return el('div', { class: 'side-now-card' }, [
    largeCover(null),
    el('h2', { class: 'side-now-title', text: IDLE_TITLE }),
    el('p', { class: 'side-empty-text', text: IDLE_TEXT }),
  ]);
}

// Carte « À propos de l'artiste » : photo, nom et, quand Spotify les donne, abonnés et genres.
function artistCard(artist, router) {
  const photo = cover(artist.images, ABOUT_PHOTO, 'cover side-about-photo');
  if (!photo.firstChild) photo.append(icon('user', ICON_PLACEHOLDER));
  const followers = Number.isFinite(artist.followers?.total) ? `${new Intl.NumberFormat('fr-FR').format(artist.followers.total)} abonnés` : null;
  const genres = (artist.genres ?? []).filter((genre) => typeof genre === 'string').slice(0, ABOUT_GENRES).join(', ');
  return el('button', { class: 'side-about', attrs: { type: 'button', 'aria-label': `${ABOUT_LABEL} : ${artist.name}` }, on: { click: () => router.navigate({ name: 'artist', id: artist.id }) } }, [
    photo,
    el('span', { class: 'side-about-label', text: ABOUT_LABEL }),
    el('span', { class: 'side-about-name', text: artist.name }),
    followers ? el('span', { class: 'side-about-line', text: followers }) : null,
    genres ? el('span', { class: 'side-about-line', text: genres }) : null,
  ]);
}

// Page de l'app qui correspond au contexte de lecture, ou null (radio, contexte inconnu).
function contextRoute(uri) {
  if (uri === REWIND_SOURCE_URI) return { name: 'rewind' };
  const [scheme, kind, id] = String(uri ?? '').split(':');
  if (scheme !== 'spotify') return null;
  if (uri.endsWith(':collection')) return { name: 'liked' };
  return ['playlist', 'album', 'artist', 'show'].includes(kind) && id ? { name: kind, id } : null;
}

function contextLink(name, uri, router) {
  const route = contextRoute(uri);
  if (!route) return el('span', { class: 'side-meta-value', text: name });
  return el('button', { class: 'side-meta-value link', attrs: { type: 'button', title: `Ouvrir ${name}` }, text: name, on: { click: () => router.navigate(route) } });
}

function metaLine(label, value, action = null) {
  return el('div', { class: action ? 'side-meta-line is-remote' : 'side-meta-line' }, [
    el('span', { class: 'side-meta-label', text: label }),
    typeof value === 'string' ? el('span', { class: 'side-meta-value', text: value }) : value,
    action,
  ]);
}

function createNowPane({ router, later, onResume, peek }) {
  const stage = el('div', { class: 'side-now-stage fuse' });
  const meta = el('div', { class: 'side-now-meta' });
  const about = el('div', { class: 'side-about-slot' });
  let cardKey = null;
  let metaKey = null;
  let aboutId = null;

  async function showAbout(track) {
    const id = idFromUri(track?.artists?.[0]?.uri);
    if (id === aboutId) return;
    aboutId = id;
    if (!id) {
      about.replaceChildren();
      return;
    }
    try {
      const artist = await get(`/v1/artists/${id}`);
      if (aboutId === id) about.replaceChildren(artistCard(artist, router));
    } catch (error) {
      if (aboutId === id) about.replaceChildren();
      log(`panneau : artiste indisponible (${statusOf(error)})`);
    }
  }

  function swapCard(next, instant) {
    if (instant) stage.replaceChildren(next);
    else fuse(stage, next, { flip: '.side-now-art', reverse: player.wentBack() });
  }

  function resumeButton(resumable) {
    const button = el('button', { class: 'side-button', attrs: { disabled: !resumable } }, [icon('computer', ICON_SMALL), el('span', { text: RESUME_LABEL })]);
    button.addEventListener('click', async () => {
      button.disabled = true;
      await onResume();
      button.disabled = false;
    });
    return button;
  }

  function show(model, { instant = false } = {}) {
    peek.hidden = !model.track;
    showAbout(model.track);
    const nextCardKey = model.track?.uri ?? '';
    if (nextCardKey !== cardKey) {
      cardKey = nextCardKey;
      swapCard(model.track ? trackCard(model.track, router) : idleCard(), instant);
    }
    const nextMetaKey = [model.contextName, model.contextUri, model.deviceName, model.resumable].join('\n');
    if (nextMetaKey === metaKey) return;
    metaKey = nextMetaKey;
    meta.replaceChildren(...[
      model.contextName ? metaLine(CONTEXT_LABEL, contextLink(model.contextName, model.contextUri, router)) : null,
      model.deviceName ? metaLine(REMOTE_LABEL, model.deviceName, resumeButton(model.resumable)) : null,
    ].filter(Boolean));
  }

  return { node: el('div', { class: 'side-now' }, [stage, peek, about, meta]), show };
}

function queueRow(track, index, { menus, toArtist }, onPlay, onRemove) {
  const remove = onPlay
    ? el('button', { class: 'side-row-remove', attrs: { type: 'button', title: QUEUE_REMOVE_LABEL, 'aria-label': `${QUEUE_REMOVE_LABEL} : ${track.name}` }, on: { click: (event) => { event.stopPropagation(); onRemove(); } } }, [icon('close', 14)])
    : null;
  const row = el('div', { class: onPlay ? 'side-row is-queued' : 'side-row is-current', attrs: onPlay ? { role: 'button', tabindex: '0' } : {} }, [
    cover(track.album?.images, COVER_ROW),
    el('span', { class: 'side-row-text' }, [
      el('span', { class: 'side-row-name', text: track.name }),
      el('span', { class: 'side-row-sub' }, artistLinks(track.artists, toArtist)),
    ]),
    onPlay ? el('span', { class: 'side-row-end' }, [el('span', { class: 'side-row-time', text: formatDuration(track.duration_ms) }), remove]) : bars(),
  ]);
  if (onPlay) {
    row.addEventListener('click', onPlay);
    row.addEventListener('keydown', (event) => {
      if (event.target !== row) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onPlay();
      } else if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault();
        onRemove();
      }
    });
  }
  row.style.setProperty('--i', index);
  menus.track(row, track);
  return row;
}

export async function playQueued(tracks, index) {
  const uris = tracks.slice(index).map((track) => track.uri);
  const context = player.getState().context;
  const contextUri = context?.virtual ? null : context?.uri ?? null;
  if (!contextUri) {
    await player.play({ uris, source: context?.virtual ? { uri: context.uri, name: context.name } : null });
    return;
  }
  try {
    await player.play({ contextUri, offsetUri: tracks[index].uri });
  } catch (error) {
    // Un titre ajouté à la main dans la file n'appartient pas au contexte : Spotify refuse alors le décalage.
    if (!OFFSET_REFUSED.includes(error.status)) throw error;
    await player.play({ uris });
  }
}

function createQueuePane({ toast, later, isVisible, menus, toArtist }) {
  const node = el('div', { class: 'side-queue' });
  let token = 0;
  let lastCall = Number.NEGATIVE_INFINITY;
  let scheduled = false;
  let signature = null;
  let upcoming = [];
  let starting = false;
  let playing = null;
  let held = false;
  let applyTimer = null;
  let dragged = false;

  async function start(index) {
    if (starting) return;
    starting = true;
    try {
      await playQueued(upcoming, index);
    } catch (error) {
      log(`lecture depuis la file refusée : ${statusOf(error)}`);
      toast(error.message ?? String(error));
    } finally {
      starting = false;
    }
  }

  const currentLabel = el('div', { class: 'side-label', text: QUEUE_CURRENT_LABEL });
  const currentList = el('div', { class: 'side-list' });
  const nextLabel = el('div', { class: 'side-label', text: QUEUE_NEXT_LABEL });
  const nextList = el('div', { class: 'side-list' });
  const nothingNext = el('p', { class: 'side-empty-text', text: QUEUE_NOTHING_NEXT });
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let rows = new Map();
  let keys = [];
  let currentUri = null;

  // Un même titre peut revenir plusieurs fois dans la file : chaque occurrence a sa propre ligne.
  function keysOf(tracks) {
    const seen = new Map();
    return tracks.map((track) => {
      const count = seen.get(track.uri) ?? 0;
      seen.set(track.uri, count + 1);
      return `${track.uri} ${count}`;
    });
  }

  // Les lignes déjà affichées restent en place dans le document : seules celles qui bougent glissent vers leur nouvelle position.
  function slide(before) {
    if (reducedMotion.matches) return;
    for (const [key, row] of rows) {
      const from = before.get(key);
      if (from === undefined) continue;
      const shift = from - row.getBoundingClientRect().top;
      if (shift !== 0) row.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: QUEUE_SLIDE_MS, easing: QUEUE_SLIDE_EASING });
    }
  }

  function showNext(next) {
    const settled = nextList.isConnected;
    const before = new Map([...rows].map(([key, row]) => [key, row.getBoundingClientRect().top]));
    const nextKeys = keysOf(next);
    const kept = new Map();
    let fresh = 0;
    nextKeys.forEach((key, index) => {
      const known = rows.get(key);
      if (known) {
        known.classList.remove('is-new');
        kept.set(key, known);
        return;
      }
      const row = queueRow(next[index], settled ? fresh : index + 1, { menus, toArtist }, () => {
        if (dragged) return;
        start(keys.indexOf(key));
      }, () => edit(upcoming.filter((_, position) => position !== keys.indexOf(key))));
      row.addEventListener('pointerdown', (event) => grab(event, row));
      if (settled) row.classList.add('is-new');
      fresh += 1;
      kept.set(key, row);
    });
    rows = kept;
    keys = nextKeys;
    nextList.classList.toggle('is-settled', settled);
    nextList.replaceChildren(...rows.values());
    if (settled) slide(before);
  }

  async function apply() {
    applyTimer = null;
    if (!playing) {
      held = false;
      return;
    }
    const wasPaused = player.getState().paused;
    try {
      await player.play({ uris: [playing.uri, ...upcoming.map((track) => track.uri)], positionMs: Math.round(player.currentPosition()) });
      if (wasPaused) await player.toggle();
    } catch (error) {
      log(`file d’attente : modification refusée (${statusOf(error)})`);
      toast(QUEUE_EDIT_ERROR);
      signature = null;
    }
    later(() => {
      if (applyTimer !== null) return;
      held = false;
      request();
    }, QUEUE_HOLD_AFTER_MS);
  }

  // L'ordre choisi s'affiche tout de suite ; tant qu'il n'est pas chez Spotify, sa réponse ne l'écrase pas.
  function edit(next) {
    held = true;
    render({ currently_playing: playing, queue: next });
    clearTimeout(applyTimer);
    applyTimer = setTimeout(apply, QUEUE_APPLY_DELAY_MS);
  }

  function grab(down, row) {
    if (down.button !== 0 || down.target.closest('.side-row-remove')) return;
    dragged = false;
    let active = false;

    function move(event) {
      if (event.pointerId !== down.pointerId) return;
      if (!active) {
        if (Math.abs(event.clientY - down.clientY) < QUEUE_DRAG_START_PX) return;
        active = true;
        dragged = true;
        row.classList.add('is-dragging');
        nextList.classList.add('is-sorting');
      }
      const others = [...nextList.children].filter((other) => other !== row);
      const before = others.find((other) => {
        const box = other.getBoundingClientRect();
        return event.clientY < box.top + box.height / 2;
      }) ?? null;
      if (before === row.nextElementSibling) return;
      const tops = new Map([...rows].map(([key, other]) => [key, other.getBoundingClientRect().top]));
      nextList.insertBefore(row, before);
      slide(tops);
    }

    function drop(event) {
      if (event.pointerId !== down.pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('pointercancel', drop);
      if (!active) return;
      row.classList.remove('is-dragging');
      nextList.classList.remove('is-sorting');
      const byRow = new Map([...rows].map(([key, other]) => [other, upcoming[keys.indexOf(key)]]));
      const order = [...nextList.children].map((other) => byRow.get(other));
      if (order.some((track, index) => track !== upcoming[index])) edit(order);
      // Le clic qui suit le relâchement ne doit pas lancer le titre déplacé.
      setTimeout(() => { dragged = false; }, 0);
    }

    // Écoute sur la fenêtre : replacer la ligne dans la liste lui ferait perdre la capture du pointeur.
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', drop);
    window.addEventListener('pointercancel', drop);
  }

  function render(data) {
    const current = isTrack(data?.currently_playing) ? data.currently_playing : null;
    const next = (Array.isArray(data?.queue) ? data.queue : []).filter(isTrack);
    const nextSignature = [current?.uri ?? '', ...next.map((track) => track.uri)].join(' ');
    if (nextSignature === signature) return;
    signature = nextSignature;
    upcoming = next;
    playing = current;
    log(`file d’attente : ${next.length} titres à suivre`);
    if (!current && next.length === 0) {
      rows = new Map();
      keys = [];
      currentUri = null;
      node.replaceChildren(emptyState(icon('queue', ICON_EMPTY), QUEUE_EMPTY_TITLE, QUEUE_EMPTY_TEXT));
      return;
    }
    if ((current?.uri ?? null) !== currentUri || !currentList.isConnected) {
      currentUri = current?.uri ?? null;
      currentList.classList.toggle('is-settled', false);
      currentList.replaceChildren(...(current ? [queueRow(current, 0, { menus, toArtist }, null)] : []));
    }
    showNext(next);
    const parts = [current && currentLabel, current && currentList, nextLabel, next.length ? nextList : nothingNext].filter(Boolean);
    if (parts.length !== node.children.length || parts.some((part, index) => node.children[index] !== part)) node.replaceChildren(...parts);
  }

  // Le lecteur vient de passer à un titre déjà listé : la file avance tout de suite, Spotify confirmera ensuite.
  function advance(uri) {
    const index = signature === null ? -1 : upcoming.findIndex((track) => track.uri === uri);
    if (index < 0) return;
    const pending = applyTimer !== null;
    render({ currently_playing: upcoming[index], queue: upcoming.slice(index + 1) });
    if (!pending) return;
    // Le lecteur a avancé avant l'envoi : l'ordre voulu repart du nouveau titre.
    clearTimeout(applyTimer);
    applyTimer = setTimeout(apply, 0);
  }

  async function load() {
    const current = ++token;
    lastCall = performance.now();
    if (signature === null) node.replaceChildren(skeleton());
    try {
      const data = await get(PATH_QUEUE);
      if (current === token && !held) render(data);
    } catch (error) {
      if (current !== token) return;
      log(`file d’attente en erreur : ${statusOf(error)}`);
      signature = null;
      node.replaceChildren(note(QUEUE_ERROR));
    }
  }

  function request(delay = 0) {
    if (scheduled || !isVisible()) return;
    scheduled = true;
    const throttle = lastCall + QUEUE_MIN_INTERVAL_MS - performance.now();
    later(() => {
      scheduled = false;
      if (isVisible()) load();
    }, Math.max(delay, throttle, 0));
  }

  return { node, request, advance };
}

function deviceStatus(device, { isLocal, pending, kind }) {
  if (pending) return STATUS_CONNECTING;
  if (device.is_restricted) return STATUS_RESTRICTED;
  if (device.is_active) return isLocal ? STATUS_ACTIVE : STATUS_PLAYING;
  return isLocal ? device.name : kind.label;
}

// Ce que joue un appareil SpotiRust (iPhone, autre ordinateur), annoncé par la synchro du compte.
function spotiRustStatus(info) {
  if (!info.track) return STATUS_OPEN;
  const what = [info.track.name, info.track.artists].filter(Boolean).join(' · ');
  return `${info.paused ? STATUS_PAUSED : STATUS_PLAYING} · ${what}`;
}

function deviceRow(device, index, { localId, pendingId, onPick }) {
  const isLocal = Boolean(device.id) && device.id === localId;
  const pending = Boolean(device.id) && device.id === pendingId;
  const info = device.spotiRust;
  const playing = Boolean(device.is_active) || Boolean(info?.track && !info.paused);
  const selectable = Boolean(device.id) && !device.is_restricted && !device.is_active && !pendingId;
  const kind = deviceKind(device.type);
  const classes = ['side-row', 'side-device', playing && 'is-active', device.is_restricted && 'is-restricted', pending && 'is-pending', (info || isLocal) && 'is-spotirust'];
  const sub = pending || isLocal || !info ? deviceStatus(device, { isLocal, pending, kind }) : spotiRustStatus(info);
  const row = el(selectable ? 'button' : 'div', {
    class: classes.filter(Boolean).join(' '),
    attrs: { 'aria-current': playing ? 'true' : null, title: info ? SPOTIRUST_LABEL : null },
    on: selectable ? { click: () => onPick(device.id) } : {},
  }, [
    el('span', { class: 'side-device-icon' }, [info || isLocal ? logo(ICON_DEVICE) : icon(kind.icon, ICON_DEVICE)]),
    el('span', { class: 'side-row-text' }, [
      el('span', { class: 'side-row-name', text: isLocal ? THIS_COMPUTER : info?.name ?? device.name }),
      el('span', { class: 'side-row-sub', text: sub }),
    ]),
    playing && !pending ? bars() : null,
  ]);
  row.style.setProperty('--i', index);
  return row;
}

function countLabel(devices) {
  if (devices === null) return DEVICES_SEARCHING;
  return `${devices.length} appareil${devices.length > 1 ? 's' : ''}`;
}

// Sortie du Mac (AirPods, casque, câble…) : le son de l'app et du moteur d'effets suit la sortie par défaut du système.
function createOutputBlock() {
  const button = el('button', { class: 'side-row side-device side-output', attrs: { type: 'button', 'aria-haspopup': 'menu' }, on: { click: () => togglePicker() } });
  const node = el('div', { class: 'side-output-block' }, [el('div', { class: 'side-label', text: OUTPUT_HEADING }), button]);
  node.hidden = true;
  let outputs = [];
  let signature = null;

  function paint() {
    const current = outputs.find((output) => output.current);
    node.hidden = !current;
    const next = JSON.stringify(outputs);
    if (!current || next === signature) return;
    signature = next;
    const kind = outputKind(current.kind);
    button.title = `${current.name} : changer de sortie`;
    button.replaceChildren(
      el('span', { class: 'side-device-icon' }, [icon(kind.icon, ICON_DEVICE)]),
      el('span', { class: 'side-row-text' }, [
        el('span', { class: 'side-row-name', text: current.name }),
        el('span', { class: 'side-row-sub', text: kind.label }),
      ]),
      el('span', { class: 'side-output-chevron' }, [icon('chevron', ICON_SMALL)]),
    );
  }

  async function refresh() {
    const found = await request('audio_outputs');
    outputs = Array.isArray(found) ? found.filter((output) => output?.uid && output.name) : [];
    paint();
  }

  async function choose(output) {
    if (output.current) return;
    if (!(await request('audio_output_set', { uid: output.uid }))) notify(OUTPUT_ERROR);
    await refresh();
    outputChanged();
  }

  function togglePicker() {
    if (isMenuAnchoredTo(button)) {
      closeMenus();
      return;
    }
    button.classList.add('is-open');
    openMenu([
      { heading: OUTPUT_HEADING },
      ...outputs.map((output) => ({ label: output.name, icon: outputKind(output.kind).icon, checked: output.current, onSelect: () => choose(output) })),
    ], { label: OUTPUT_HEADING, anchor: button, below: true });
    // Le menu se ferme sans prévenir : la flèche se replie dès qu'il n'est plus ancré au bouton.
    const settle = () => (isMenuAnchoredTo(button) ? requestAnimationFrame(settle) : button.classList.remove('is-open'));
    requestAnimationFrame(settle);
  }

  return { node, refresh };
}

function createDevicesPane({ getPendingId, onPick }) {
  const count = el('div', { class: 'side-label' });
  const refreshButton = el('button', { class: 'side-button side-refresh', on: { click: () => refresh() } }, [icon('refresh', ICON_SMALL), el('span', { text: REFRESH_LABEL })]);
  const content = el('div', { class: 'side-devices-content' });
  const output = createOutputBlock();
  let devices = null;
  let failed = false;
  let token = 0;
  let signature = null;
  let shownIds = null;

  // Un appareil à la fois Spotify Connect et SpotiRust (l'ordinateur) n'a qu'une ligne ; l'iPhone, qui joue hors de Spotify, a la sienne.
  function merged() {
    const extra = spotiRustDevices();
    const byConnect = new Map(extra.filter((info) => info.connectId).map((info) => [info.connectId, info]));
    const connect = (devices ?? []).map((device) => (byConnect.has(device.id) ? { ...device, spotiRust: byConnect.get(device.id) } : device));
    const known = new Set(connect.map((device) => device.id));
    const alone = extra.filter((info) => !info.connectId || !known.has(info.connectId)).map((info) => ({ id: null, name: info.name, type: info.kind, is_active: false, spotiRust: info }));
    return [...connect, ...alone];
  }

  const isPlaying = (device) => Boolean(device.is_active) || Boolean(device.spotiRust?.track && !device.spotiRust.paused);

  function list(localId, pendingId) {
    const ordered = merged().sort((a, b) => Number(isPlaying(b)) - Number(isPlaying(a)));
    const ids = ordered.map((device) => device.spotiRust?.id ?? device.id).join(' ');
    // Même liste qu'avant (seul un état a changé) : on ne rejoue pas l'entrée en cascade.
    const settled = ids === shownIds;
    shownIds = ids;
    return el('div', { class: settled ? 'side-list is-settled' : 'side-list' }, ordered.map((device, index) => deviceRow(device, index, { localId, pendingId, onPick })));
  }

  function parts(localId, pendingId) {
    const warning = failed ? [note(DEVICES_ERROR)] : [];
    if (devices === null && spotiRustDevices().length === 0) return failed ? warning : [skeleton()];
    if (merged().length === 0) return [...warning, emptyState(icon('devices', ICON_EMPTY), DEVICES_EMPTY_TITLE, DEVICES_EMPTY_TEXT)];
    return [...warning, list(localId, pendingId)];
  }

  function render() {
    const localId = player.getState().deviceId;
    const pendingId = getPendingId();
    const nextSignature = JSON.stringify([failed, localId, pendingId, devices, spotiRustDevices().map(({ seenAt, at, position, ...rest }) => rest)]);
    if (nextSignature === signature) return;
    signature = nextSignature;
    count.textContent = countLabel(devices === null && spotiRustDevices().length === 0 ? null : merged());
    content.replaceChildren(...parts(localId, pendingId));
  }

  async function refresh() {
    const current = ++token;
    refreshButton.classList.add('is-loading');
    output.refresh();
    try {
      const data = await get(PATH_DEVICES);
      if (current !== token) return;
      devices = (Array.isArray(data?.devices) ? data.devices : []).filter(Boolean);
      failed = false;
      log(`appareils : ${devices.length} trouvés`);
    } catch (error) {
      if (current !== token) return;
      failed = true;
      log(`appareils en erreur : ${statusOf(error)}`);
    }
    refreshButton.classList.remove('is-loading');
    render();
  }

  onSpotiRustDevices(() => render());

  return { node: el('div', { class: 'side-devices' }, [output.node, el('div', { class: 'side-toolbar' }, [count, refreshButton]), content]), refresh, render };
}

// icons.js n'a pas d'icône « plein écran » : quatre coins tracés au trait.
function expandIcon(size) {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) {
    svg.setAttribute(name, value);
  }
  svg.classList.add('icon', 'icon-expand');
  for (const d of EXPAND_PATHS) {
    const path = document.createElementNS(SVG_NAMESPACE, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    svg.append(path);
  }
  return svg;
}

const report = (error) => log(`paroles en grand : commande refusée (${error.status ?? error.name})`);

// Commandes posées sur la pochette, visibles au survol ou au clavier.
function stageControls() {
  const button = (name, label, onClick, className = '') => el('button', { class: `lyrics-stage-control ${className}`.trim(), attrs: { type: 'button', title: label, 'aria-label': label }, on: { click: () => Promise.resolve(onClick()).catch(report) } }, [icon(name, name === 'play' ? ICON_STAGE_PLAY : ICON_STAGE_SKIP)]);
  return el('div', { class: 'lyrics-stage-controls' }, [
    button('previous', STAGE_PREVIOUS_LABEL, player.previous),
    button('play', STAGE_PLAY_LABEL, player.toggle, 'is-toggle'),
    button('next', STAGE_NEXT_LABEL, player.next),
  ]);
}

// Volume posé en bas à gauche de la pochette, visible au survol comme les commandes de lecture.
function stageVolume() {
  const scale = createScale({ onChange: (ratio) => player.setVolume(ratio).catch(report) });
  const glyph = el('span', { class: 'lyrics-stage-volume-icon', attrs: { 'aria-hidden': 'true' } });
  const node = el('div', { class: 'lyrics-stage-volume', attrs: { role: 'group', 'aria-label': STAGE_VOLUME_LABEL, title: STAGE_VOLUME_LABEL } }, [glyph, scale.node]);
  node.paint = (volume) => {
    scale.set(volume);
    const name = volume === 0 ? 'volumeMuted' : 'volume';
    if (glyph.dataset.shown === name) return;
    glyph.dataset.shown = name;
    glyph.replaceChildren(icon(name, STAGE_VOLUME_ICON));
  };
  node.addEventListener('wheel', (event) => {
    event.preventDefault();
    const next = Math.min(1, Math.max(0, player.getState().volume - Math.sign(event.deltaY) * STAGE_VOLUME_STEP));
    node.paint(next);
    player.setVolume(next).catch(report);
  }, { passive: false });
  node.paint(player.getState().volume);
  return node;
}

function syncStageVolume(root, volume) {
  for (const node of root.querySelectorAll('.lyrics-stage-volume')) node.paint?.(volume);
}

function syncStageToggle(root, paused) {
  const name = paused ? 'play' : 'pause';
  const label = paused ? STAGE_PLAY_LABEL : STAGE_PAUSE_LABEL;
  for (const toggle of root.querySelectorAll('.lyrics-stage-control.is-toggle')) {
    if (toggle.dataset.shown === name) continue;
    toggle.dataset.shown = name;
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    toggle.replaceChildren(icon(name, ICON_STAGE_PLAY));
  }
}

function stageInfo(track) {
  const frame = cover(track?.album?.images, COVER_STAGE, 'cover lyrics-stage-cover');
  if (!frame.firstChild) {
    frame.classList.add('is-placeholder');
    frame.append(icon('disc', ICON_PLACEHOLDER));
  }
  if (track) frame.append(stageControls(), stageVolume());
  return [
    frame,
    el('h2', { class: 'lyrics-stage-title', text: track?.name ?? IDLE_TITLE }),
    track ? el('p', { class: 'lyrics-stage-artists', text: artistNames(track.artists) }) : null,
    track?.album?.name ? el('p', { class: 'lyrics-stage-album', text: track.album.name }) : null,
  ].filter(Boolean);
}

function backdropImage(images) {
  const url = pickImage(images, BACKDROP_SIZE);
  if (!url) return [];
  const canvas = blurredCover(url, { onReady: () => canvas.classList.add('is-loaded') });
  return [canvas];
}

// Le plein écran vit hors du panneau : il reste ouvert même si le panneau se ferme derrière lui.
function createLyricsStage({ later, onToggle }) {
  const backdrop = el('div', { class: 'lyrics-stage-backdrop', attrs: { 'aria-hidden': 'true' } });
  const info = el('div', { class: 'lyrics-stage-info fuse' });
  const scroller = el('div', { class: 'lyrics-stage-scroller' });
  let isOpen = false;
  let infoKey;
  let returnFocus = null;
  let leaveToken = 0;
  const lyrics = createLyricsPane({ getScroller: () => scroller, isLive: () => isOpen && !document.hidden, focusRatio: STAGE_FOCUS_RATIO });
  scroller.append(lyrics.node);
  const veil = el('div', { class: 'lyrics-stage-veil' });
  let stopPulse = null;
  let pulse = 0;
  let prefs = readStagePrefs();

  // Le voile s'éclaircit avec le son : seule son opacité change, ce que le compositeur gère sans redessiner la page.
  function onPulse(levels) {
    const loud = Math.min(1, Math.max(...levels.map((level, band) => level * PULSE_WEIGHTS[band])));
    pulse = Math.max(loud, pulse * PULSE_DECAY);
    veil.style.opacity = (1 - pulse * prefs.pulseLevel * PULSE_DEPTH_MAX).toFixed(3);
  }

  function setPulse(on) {
    if (on === Boolean(stopPulse)) return;
    if (on) {
      stopPulse = watchPulse(onPulse);
      return;
    }
    stopPulse();
    stopPulse = null;
    pulse = 0;
    veil.style.removeProperty('opacity');
  }
  const closeButton = el('button', { class: 'control lyrics-stage-close', attrs: { title: STAGE_CLOSE_LABEL, 'aria-label': STAGE_CLOSE_LABEL }, on: { click: () => close() } }, [icon('close', ICON_CONTROL)]);
  const fullscreenButton = el('button', { class: 'control lyrics-stage-fullscreen', on: { click: () => setFullscreen(!isFullscreen()) } }, [expandIcon(ICON_CONTROL)]);
  let enteredFullscreen = false;

  // La fenêtre peut aussi quitter le plein écran par le bouton vert de macOS : on mesure plutôt que de mémoriser.
  function isFullscreen() {
    return window.innerHeight >= window.screen.height;
  }

  function syncFullscreen() {
    const active = isFullscreen();
    const label = active ? FULLSCREEN_OFF_LABEL : FULLSCREEN_ON_LABEL;
    fullscreenButton.title = label;
    fullscreenButton.setAttribute('aria-label', label);
    fullscreenButton.setAttribute('aria-pressed', String(active));
    fullscreenButton.classList.toggle('is-on', active);
  }

  function setFullscreen(on) {
    enteredFullscreen = on;
    send('fullscreen', { on });
  }

  const node = el('div', { class: 'lyrics-stage', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': STAGE_LABEL, tabindex: '-1' } }, [
    backdrop,
    veil,
    el('div', { class: 'lyrics-stage-grid' }, [info, scroller]),
    fullscreenButton,
    closeButton,
  ]);

  // Les réglages sont relus à chaque ouverture : la page Paramètres n'est jamais visible en même temps.
  function applyPrefs() {
    const next = readStagePrefs();
    if (next.backdrop !== prefs.backdrop) infoKey = undefined;
    prefs = next;
    node.style.setProperty('--stage-dim', String(prefs.dim));
    node.style.setProperty('--stage-text', String(textScaleOf(prefs)));
  }

  function show({ track, duration }) {
    const key = track?.uri ?? '';
    if (key !== infoKey) {
      infoKey = key;
      fuse(backdrop, el('div', { class: 'lyrics-stage-layer' }, prefs.backdrop === BACKDROP_COVER ? backdropImage(track?.album?.images) : []));
      fuse(info, el('div', { class: 'lyrics-stage-card' }, stageInfo(track)), { flip: '.lyrics-stage-cover', reverse: player.wentBack() });
    }
    lyrics.show(track, duration);
    syncStageToggle(info, player.getState().paused);
    // Sans paroles, la pochette occupe seule le centre de l'écran.
    if (!track) node.classList.add('is-solo');
    else lyricsAvailable(track, duration).then((available) => {
      if (infoKey === key) node.classList.toggle('is-solo', !available);
    });
  }

  function tick() {
    lyrics.tick();
    const { paused, volume } = player.getState();
    syncStageToggle(info, paused);
    syncStageVolume(info, volume);
  }

  function onKey(event) {
    if (isOverlayOpen()) return;
    if (event.key.toLowerCase() === FULLSCREEN_KEY && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      setFullscreen(!isFullscreen());
      return;
    }
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  }

  function open(target, host, opener) {
    if (isOpen || !host) return;
    isOpen = true;
    leaveToken++;
    returnFocus = opener ?? null;
    node.classList.remove('is-leaving');
    if (node.parentNode !== host) host.append(node);
    applyPrefs();
    show(target);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', syncFullscreen);
    syncFullscreen();
    if (prefs.windowFull && !isFullscreen()) setFullscreen(true);
    // Sur un fond uni il n'y a rien à éclaircir : le moteur audio n'est pas sollicité.
    setPulse(prefs.pulse && prefs.backdrop === BACKDROP_COVER && !reducedMotion.matches);
    // Le focus va au cadre et non au bouton : la barre d'espace reste lecture/pause.
    node.focus({ preventScroll: true });
    onToggle();
    lyrics.tick();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', syncFullscreen);
    if (enteredFullscreen && isFullscreen()) setFullscreen(false);
    enteredFullscreen = false;
    setPulse(false);
    node.classList.add('is-leaving');
    const leave = ++leaveToken;
    later(() => {
      if (leave === leaveToken) node.remove();
    }, reducedMotion.matches ? 0 : STAGE_LEAVE_MS);
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    returnFocus = null;
    onToggle();
  }

  function dispose() {
    isOpen = false;
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', syncFullscreen);
    setPulse(false);
    node.remove();
  }

  return { open, close, show, dispose, tick, isOpen: () => isOpen };
}

function buildSection(name, content) {
  return el('section', { class: 'side-pane', attrs: { id: `side-pane-${name}`, 'aria-label': TAB_LABELS[name] } }, [content]);
}

export function createSidePanel({ router, toast }) {
  const stored = readStored();
  const timeouts = new Set();
  const polls = new Map();
  let open = false;
  let tab = stored.tab;
  let disposed = false;
  let transferring = null;
  let shownUri = null;
  let localDeviceId = null;

  function later(task, delay) {
    const id = setTimeout(() => {
      timeouts.delete(id);
      task();
    }, delay);
    timeouts.add(id);
  }

  const isShown = (name) => !disposed && open && tab === name && !document.hidden;

  const peekWindow = el('div', { class: 'side-peek-window' });
  const preview = createLyricsPane({ getScroller: () => peekWindow, isLive: () => isShown('now') && !stage.isOpen(), compact: true, focusRatio: PEEK_FOCUS_RATIO });
  peekWindow.append(preview.node);
  const expandButton = el('button', { class: 'control side-peek-expand', attrs: { title: EXPAND_LABEL, 'aria-label': EXPAND_LABEL }, on: { click: () => stage.open(lyricsTarget(), node.closest('.shell'), expandButton) } }, [expandIcon(ICON_SMALL)]);
  // Sans paroles, l'aperçu laisse place à une simple barre qui ouvre le plein écran sur la pochette.
  const soloButton = el('button', { class: 'side-stage-bar', attrs: { type: 'button' }, on: { click: () => stage.open(lyricsTarget(), node.closest('.shell'), soloButton) } }, [expandIcon(ICON_SMALL), el('span', { text: SOLO_LABEL })]);
  const peek = el('section', { class: 'side-peek', attrs: { 'aria-label': PEEK_LABEL, hidden: true } }, [
    el('div', { class: 'side-peek-head' }, [el('span', { class: 'side-label', text: PEEK_LABEL }), expandButton]),
    peekWindow,
    soloButton,
  ]);
  const stage = createLyricsStage({ later, onToggle: () => syncPolling() });

  const panes = {
    now: createNowPane({ router, later, onResume: () => transfer(player.getState().deviceId), peek }),
    queue: createQueuePane({ toast, later, isVisible: () => isShown('queue'), menus: router.menus, toArtist: (id) => router.navigate({ name: 'artist', id }) }),
    lyrics: createLyricsPane({ getScroller: () => body, isLive: () => isShown('lyrics') }),
    devices: createDevicesPane({ getPendingId: () => transferring, onPick: transfer }),
  };
  const sections = Object.fromEntries(TABS.map((name) => [name, buildSection(name, panes[name].node)]));
  const title = el('h2', { class: 'side-title' });
  const body = el('div', { class: 'side-body' }, Object.values(sections));
  const closeButton = el('button', { class: 'control side-close', attrs: { title: CLOSE_LABEL, 'aria-label': CLOSE_LABEL }, on: { click: closeOrBack } }, [icon('close', ICON_CONTROL)]);
  const node = el('aside', { class: 'side-panel', attrs: { 'aria-label': PANEL_LABEL }, on: { keydown: onPanelKey } }, [el('header', { class: 'side-head' }, [title, closeButton]), body]);
  const toggles = {
    queue: toggleButton('queue', QUEUE_BUTTON_LABEL, () => toggle('queue')),
    lyrics: toggleButton('lyrics', LYRICS_BUTTON_LABEL, () => toggle('lyrics')),
    devices: toggleButton('devices', DEVICES_BUTTON_LABEL, () => toggle('devices')),
  };

  const handle = el('button', { class: 'side-handle', attrs: { type: 'button', title: HANDLE_LABEL, 'aria-label': HANDLE_LABEL }, on: { click: () => reveal(tab) } }, [icon('chevron', ICON_SMALL)]);

  function checkLyrics(uri) {
    const { track, duration } = lyricsTarget();
    if (!track) {
      toggles.lyrics.hidden = false;
      peek.classList.remove('is-empty');
      return;
    }
    lyricsAvailable(track, duration).then((available) => {
      if (shownUri !== uri) return;
      toggles.lyrics.hidden = !available;
      peek.classList.toggle('is-empty', !available);
    });
  }

  function nowModel(state) {
    const deviceName = state.remote?.name ?? null;
    return { track: state.track, contextName: state.context?.name ?? null, contextUri: state.context?.uri ?? null, deviceName, resumable: Boolean(deviceName && state.deviceId) };
  }

  function setPoll(name, wanted, interval, task) {
    if (wanted === polls.has(name)) return;
    if (!wanted) {
      clearInterval(polls.get(name));
      polls.delete(name);
      return;
    }
    polls.set(name, setInterval(task, interval));
    task();
  }

  function syncPolling() {
    const visible = !disposed && open && !document.hidden;
    const staged = !disposed && stage.isOpen() && !document.hidden;
    setPoll('devices', visible && tab === 'devices', DEVICES_POLL_MS, panes.devices.refresh);
    setPoll('lyrics', visible && tab === 'lyrics', LYRICS_TICK_MS, panes.lyrics.tick);
    // Le plein écran des paroles recouvre l'aperçu : il s'arrête tant qu'il est caché.
    setPoll('preview', visible && tab === 'now' && !staged, LYRICS_TICK_MS, preview.tick);
    setPoll('stage', staged, LYRICS_TICK_MS, stage.tick);
  }

  function showActive() {
    if (tab === 'now') {
      panes.now.show(nowModel(player.getState()), { instant: true });
      showPreview();
    } else if (tab === 'queue') panes.queue.request();
    else if (tab === 'lyrics') showLyrics();
    else panes.devices.render();
  }

  function lyricsTarget() {
    const state = player.getState();
    return { track: state.track, duration: state.duration };
  }

  function showLyrics() {
    const { track, duration } = lyricsTarget();
    panes.lyrics.show(track, duration);
  }

  function showPreview() {
    const { track, duration } = lyricsTarget();
    preview.show(track, duration);
  }

  function setTitle(text, parts = [text]) {
    if (title.textContent === text) return;
    title.replaceChildren(...parts);
    title.title = text;
    if (!reducedMotion.matches) title.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: TITLE_SWAP_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  }

  function syncTitle() {
    const context = tab === 'now' ? player.getState().context : null;
    if (!context?.name) {
      setTitle(TAB_LABELS[tab]);
      return;
    }
    setTitle(`${TAB_LABELS.now} dans ${context.name}`, [`${TAB_LABELS.now} dans `, contextLink(context.name, context.uri, router)]);
  }

  function update(next = {}) {
    const previousTab = tab;
    if (next.open !== undefined) open = next.open;
    if (next.tab !== undefined) tab = next.tab;
    node.classList.toggle('is-open', open);
    node.closest('.shell')?.classList.toggle('has-side-panel', open);
    for (const name of TABS) sections[name].hidden = name !== tab;
    syncTitle();
    const closeLabel = tab === HOME_TAB ? CLOSE_LABEL : BACK_LABEL;
    closeButton.title = closeLabel;
    closeButton.setAttribute('aria-label', closeLabel);
    if (tab !== previousTab) body.scrollTop = 0;
    for (const [name, button] of Object.entries(toggles)) {
      const pressed = open && tab === name;
      button.setAttribute('aria-pressed', String(pressed));
      button.classList.toggle('is-on', pressed);
    }
    syncPolling();
    if (open) showActive();
  }

  function commit(next) {
    update(next);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ open, tab }));
  }

  // Réglages, rétrospective et statistiques prennent toute la largeur et cachent le panneau : on les quitte pour l'afficher.
  const coveredByPage = () => document.documentElement.classList.contains('in-settings') || document.body.classList.contains('is-retro');

  function reveal(name) {
    if (coveredByPage()) {
      if (router.canGoBack()) router.back();
      else router.navigate({ name: 'home' });
    }
    commit({ open: true, tab: name });
  }

  function toggle(name) {
    if (open && tab === name && !coveredByPage()) commit({ open: false });
    else reveal(name);
  }

  function close() {
    const hadFocus = node.contains(document.activeElement);
    commit({ open: false });
    if (hadFocus) (toggles[tab] ?? toggles.queue).focus();
  }

  function closeOrBack() {
    if (tab === HOME_TAB) close();
    else commit({ tab: HOME_TAB });
  }

  function onPanelKey(event) {
    if (event.key === 'Escape') close();
  }

  function showRemote(state) {
    const elsewhere = Boolean(state.remote) && !state.paused;
    const label = elsewhere ? DEVICES_REMOTE_LABEL : DEVICES_BUTTON_LABEL;
    toggles.devices.classList.toggle('has-remote', elsewhere);
    toggles.devices.title = label;
    toggles.devices.setAttribute('aria-label', label);
  }

  function refreshView() {
    const state = player.getState();
    const model = nowModel(state);
    const uri = model.track?.uri ?? null;
    if (uri !== shownUri) {
      shownUri = uri;
      if (uri) panes.queue.advance(uri);
      checkLyrics(uri);
      panes.queue.request(QUEUE_SETTLE_MS);
    }
    node.classList.toggle('is-playing', Boolean(state.track) && !state.paused);
    if (isShown('now')) {
      panes.now.show(model);
      showPreview();
    }
    if (isShown('lyrics')) showLyrics();
    if (stage.isOpen()) stage.show(lyricsTarget());
  }

  function finishTransfer() {
    transferring = null;
    if (isShown('devices')) panes.devices.refresh();
    else panes.devices.render();
    player.followRemote();
  }

  async function transfer(deviceId) {
    if (!deviceId || transferring) return;
    transferring = deviceId;
    panes.devices.render();
    try {
      await put(PATH_PLAYER, { body: { device_ids: [deviceId], play: true } });
      log('transfert de lecture accepté');
      // Spotify met un instant à refléter le nouvel appareil actif.
      later(finishTransfer, TRANSFER_SETTLE_MS);
    } catch (error) {
      log(`transfert de lecture refusé : ${statusOf(error)}`);
      toast(TRANSFER_ERROR);
      finishTransfer();
    }
  }

  function onPlayerState(state) {
    if (disposed) return;
    syncTitle();
    showRemote(state);
    if (state.deviceId !== localDeviceId) {
      localDeviceId = state.deviceId;
      panes.devices.render();
    }
    refreshView();
  }

  function onVisibility() {
    syncPolling();
    if (document.hidden) return;
    if (open) showActive();
    if (stage.isOpen()) stage.show(lyricsTarget());
  }

  function dispose() {
    disposed = true;
    stage.dispose();
    stopQueueWatch();
    stopPlayerWatch();
    for (const id of timeouts) clearTimeout(id);
    timeouts.clear();
    syncPolling();
    document.removeEventListener('visibilitychange', onVisibility);
    node.closest('.shell')?.classList.remove('has-side-panel');
  }

  update();
  const stopPlayerWatch = player.subscribe(onPlayerState);
  // Un titre ajouté par le menu contextuel ne change pas le titre en cours : la file est relue à la demande.
  const stopQueueWatch = onQueueChange(() => panes.queue.request(QUEUE_SETTLE_MS));
  document.addEventListener('visibilitychange', onVisibility);
  // Le panneau n'est rattaché à .shell qu'une fois rendu à l'appelant : l'état mémorisé s'applique au tour suivant.
  if (stored.open) later(() => update({ open: true }), 0);

  return { node, handle, buttons: [toggles.queue, toggles.lyrics, toggles.devices], showNow: () => reveal(HOME_TAB), dispose };
}
