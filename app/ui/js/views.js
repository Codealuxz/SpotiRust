import { get, getFast, peek, put } from './api.js';
import { pluginTab, pageShown } from './plugins.js';
import { likedLibrary } from './liked-library.js';
import { wasHeard } from './history.js';
import { log, request } from './bridge.js';
import { el, clear, formatDuration, artistNames, artistLinks, cover, pickImage, blurredCover } from './dom.js';
import { icon } from './icons.js';
import { STYLES, stylesOf, hasGenres, fetchGenres } from './genres.js';
import * as player from './player.js';
import { renderSettings } from './fx-ui.js';
import { closeMenus, openMenu, isMenuAnchoredTo } from './menu.js';
import { createMenus, shufflePlay, shuffleFrom, shuffledAfter, wholeOrShown, loadSaved, showSaved, onLikedChange } from './actions.js';
import { discoverSpotifyPlaylists } from './discover.js';
import { playlistCover, isSpotifyGenerated } from './thumbs.js';
import { recommend, currentRadio } from './recommend.js';
import { showCard } from './podcasts.js';
import { snapshotBefore } from './playlist-tools.js';
import { buildOf, buildPanel } from './building.js';
import { openJackpot } from './roulette.js';
import { MONTHS, readPeriod, writePeriod, periodLabel, rewindTracks } from './rewind.js';
import { cycleShuffle, isSmartEnabled, isSmartShuffle, onSmartShuffle, setSmart, shuffleLabel } from './smart-shuffle.js';
import { MIXES, mixOf, moreSuggestions, shownSuggestions } from './mixes.js';
import {
  loadPlaylists, readArchives, loadProfile, findPlaylist, loadTopArtists, loadTopTracks, isDenied,
  parsePlaylistLink, playlistIdFromUri, readPinned, findPinned, pinPlaylist, unpinPlaylist, renamePinned, loadPinnedDetails,
  isEditablePlaylist, isOwnPlaylist, readPeek, writePeek, readSort, writeSort, SORT_KEYS, DEFAULT_SORT, LIKED_ID,
  markRecent, routeKey, contextKey, REWIND_SOURCE_URI, readRecent, patchPlaylist,
} from './library.js';

// Jours de renouvellement des playlists de la semaine (0 = dimanche). Les noms couvrent un compte en français ou en anglais.
const WEEKLY_DROPS = [
  { day: 5, match: /radar des sorties|release radar/i, kicker: 'Nouveau ce vendredi', hint: 'Les sorties de la semaine des artistes que tu écoutes, renouvelées aujourd’hui.' },
  { day: 1, match: /d[ée]couvertes de la semaine|discover weekly/i, kicker: 'Nouveau ce lundi', hint: 'Trente titres choisis pour toi, renouvelés aujourd’hui.' },
];
const WEEKLY_COVER = 240;
// Masquée jusqu'au prochain renouvellement : la clé retient la playlist et le jour.
const WEEKLY_HIDDEN_KEY = 'spotirust.weeklyHidden';
const PAGE_SIZE = 50;
// Les titres likés sont joués comme une liste : cette source les fait apparaître comme le contexte en cours.
const LIKED_SOURCE = { uri: 'spotify:collection', name: 'Titres likés' };
const REWIND_SOURCE = { uri: REWIND_SOURCE_URI, name: 'Rewind Machine' };
const RUNTIME_FIELDS = 'total,items(item(duration_ms),track(duration_ms))';
const RUNTIME_SCAN_MAX = 5000;
const MS_PER_MIN = 60000;
const runtimes = new Map();
const ALBUM_PAGES = 20;
const SEARCH_LIMIT = 10;
const FOLLOWED_PAGES = 10;
// Spotify refuse désormais plus de 10 albums par requête sur la discographie d'un artiste.
const ARTIST_ALBUM_LIMIT = 10;
const ARTIST_ALBUM_PAGES = 3;
const ARTIST_TOP_COUNT = 10;
const HISTORY_LIMIT = 50;
const QUICK_COUNT = 7;
const LIKED_NAME = 'Titres likés';
const QUICK_COVER = 60;
const RECENT_COUNT = 10;
const RECENT_COVER = 48;
const MORNING_FROM = 5;
const AFTERNOON_FROM = 12;
const EVENING_FROM = 18;
const RADIO_TITLE = 'Radio';
const RADIO_EMPTY = 'Lance une radio depuis le clic droit d’un titre : elle s’affichera ici.';
const MORE_LABEL = 'Plus d’options';
const SPOTIFY_PLAYLIST_NAME = 'Playlist Spotify';
const QUEUE_WINDOW = 200;
const LIKED_SHUFFLE_PAGES = 3;
const COVER_ROW = 36;
const COVER_HEAD = 168;
const COVER_CARD = 180;
const COVER_STRIP = 84;
const SEARCH_TRACK_MAX = 50;
const SEARCH_FILTERS = [
  { key: 'all', label: 'Tout' },
  { key: 'track', label: 'Titres' },
  { key: 'artist', label: 'Artistes' },
  { key: 'album', label: 'Albums' },
  { key: 'playlist', label: 'Playlists' },
  { key: 'show', label: 'Podcasts' },
];
const COVER_MOSAIC = 32;
const MOSAIC_TILES = 4;
const CARD_LEAVE_MS = 200;
// Un peu plus que le fondu de .view-backdrop (700 ms).
const BACKDROP_FADE_MS = 800;
const QUEUE_REFRESH_DELAY_MS = 700;
const SPOTIFY_OWNER_ID = 'spotify';
const SEARCH_TYPES = 'track,album,artist,playlist,show';
const RENDER_CHUNK = 50;
// Styles demandés par petits lots : les puces se remplissent au fil de l'eau (une requête par seconde côté service).
const STYLE_BATCH = 4;
const STYLE_PAGE = 0.7;
// Un peu plus que le repos imposé côté natif après un refus du service.
const STYLE_PAUSE_MS = 95000;
const STYLE_RETRIES = 3;
const ADVANCE_MARGIN = 600;
const FULL_LOAD_MAX = 3000;
const FILTER_DEBOUNCE_MS = 160;
const SAVE_ICON = 18;
const BAR_ICON = 22;
const TRACK_URI_PREFIX = 'spotify:track:';
const FILTER_LABEL = 'Rechercher dans la playlist';
const SORT_MENU_LABEL = 'Tri de la playlist';
const SORT_LABELS = { custom: 'Tri personnalisé', title: 'Titre', artist: 'Artiste', album: 'Album', added: 'Date d’ajout', duration: 'Durée' };
const EMPTY_LIST = 'Aucun titre ici.';
const EMPTY_FILTER = 'Aucun titre ne correspond à la recherche.';
const PEEK_SKELETON_ROWS = 8;
const PEEK_BUSY_RETRY_MS = 500;
const PEEK_BUSY_RETRIES = 12;
const PEEK_FAILED = 'Impossible de lire les titres de cette playlist pour l’instant.';
const RECO_COUNT = 10;
const RECO_SKELETON_ROWS = 5;
const RECO_MARGIN = '300px';
const RECO_EXHAUSTED = 'Pas d’autres recommandations pour l’instant.';
const EDIT_TITLE_LABEL = 'Modifier les détails';
const DRAG_THRESHOLD = 6;
const DRAG_EDGE = 70;
const DRAG_SCROLL_STEP = 14;
const REORDER_NEEDS_CUSTOM = 'Repasse en « Tri personnalisé » et vide la recherche pour réordonner.';
const REORDER_UNALIGNED = 'Cette playlist contient des éléments masqués : l’ordre ne peut pas être modifié ici.';
const REORDER_ERROR = 'Impossible de déplacer ce titre.';

const collator = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });
const byText = (read) => (first, second) => collator.compare(read(first), read(second));
const SORTERS = {
  title: byText((entry) => entry.track.name ?? ''),
  artist: byText((entry) => artistNames(entry.track.artists)),
  album: byText((entry) => entry.track.album?.name ?? ''),
  added: byText((entry) => entry.addedAt ?? ''),
  duration: (first, second) => (first.track.duration_ms ?? 0) - (second.track.duration_ms ?? 0),
};
// Minuscules sans accents : « ete » trouve « Été ».
const normalize = (text) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
const visibilityOf = (playlist) => playlist.collaborative ? 'Collaborative' : playlist.public === false ? 'Privée' : 'Publique';
const isDefaultSort = (sort) => sort.key === DEFAULT_SORT.key && !sort.desc;
const PLAYLIST_RESTRICTION = 'Spotify ne laisse une app tierce lister que les playlists dont tu es propriétaire ou collaborateur. La lecture reste possible avec le bouton ci-dessus.';
const FOR_YOU_HINT = 'Aucune playlist Spotify ici pour l’instant. Ajoute Radar des sorties, Découvertes de la semaine, ta daylist ou tes Daily Mix à ta bibliothèque dans Spotify, ou colle leur lien ci-dessous : elles apparaîtront ici.';
const PIN_LABEL = 'Ajouter une playlist Spotify par lien';
const PIN_INVALID = 'Lien non reconnu. Colle un lien du type https://open.spotify.com/playlist/… ou spotify:playlist:…';
const PIN_DUPLICATE = 'Cette playlist est déjà affichée.';
const PIN_ADDED = 'Playlist épinglée.';
const PIN_REMOVE_LABEL = 'Retirer de l’accueil';
const PINNED_SUB = 'Épinglée';
const PINNED_META = 'Playlist épinglée';

const describe = (error) => `${error.status ?? ''} ${error.message ?? error}`.trim();

// Une section de l'accueil en échec est journalisée puis omise : elle ne doit jamais faire tomber la page.
const settle = (section, pending) => pending.catch((error) => {
  log(`accueil, ${section} en erreur : ${describe(error)}`);
  return null;
});

// Mise à jour d'une liste affichée depuis la mémoire : les titres retirés sortent, les nouveaux glissent, les autres se replacent.
const SWAP_TIMING = { duration: 360, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };
const SWAP_LEAVE_MS = 180;
const SWAP_SLIDE_PX = 14;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function shuffled(items) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const swap = Math.floor(Math.random() * (index + 1));
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

function greeting() {
  const hour = new Date().getHours();
  if (hour >= MORNING_FROM && hour < AFTERNOON_FROM) return 'Bonjour';
  return hour >= AFTERNOON_FROM && hour < EVENING_FROM ? 'Bon après-midi' : 'Bonsoir';
}

// Un seul appel pour l'accueil : les titres écoutés et leurs contextes (playlist, album) en sortent tous les deux.
// « heardOnly » écarte les titres passés avant 45 s : l'accueil s'en sert pour suggérer.
async function recentHistory({ heardOnly = false } = {}) {
  const page = await get('/v1/me/player/recently-played', { limit: HISTORY_LIMIT });
  return (page?.items ?? []).filter((entry) => entry?.track && (!heardOnly || wasHeard(entry.track)));
}

// Décrit le contexte d'une écoute s'il est affichable : un album (repris du titre), une playlist de la bibliothèque, épinglée ou générée par Spotify.
function describeContext(uri, track, playlists) {
  const kind = uri.split(':')[1];
  if (kind === 'album' && track.album?.uri === uri && track.album.id) return { kind, id: track.album.id, uri, name: track.album.name, images: track.album.images, entity: track.album };
  const id = playlistIdFromUri(uri);
  if (!id) return null;
  const known = playlists.find((playlist) => playlist.id === id);
  if (known) return { kind, id, uri, name: known.name, images: known.images, entity: known };
  const pin = findPinned(id);
  if (!pin && !isSpotifyGenerated(id)) return null;
  const name = pin?.name ?? SPOTIFY_PLAYLIST_NAME;
  return { kind, id, uri, name, images: null, entity: { id, name } };
}

function recentContexts(history, playlists) {
  const seen = new Set();
  const picks = [];
  for (const { context, track } of history) {
    if (picks.length === QUICK_COUNT) break;
    if (!context?.uri || seen.has(context.uri)) continue;
    seen.add(context.uri);
    const pick = describeContext(context.uri, track, playlists);
    if (pick) picks.push(pick);
  }
  const spare = playlists
    .filter((playlist) => playlist.uri && !seen.has(playlist.uri))
    .map((playlist) => ({ kind: 'playlist', id: playlist.id, uri: playlist.uri, name: playlist.name, images: playlist.images, entity: playlist }));
  return [...picks, ...spare].slice(0, QUICK_COUNT);
}

// Spotify répond 403 ou 404 pour ses propres playlists : l'en-tête vient alors de la bibliothèque ou de l'épingle.
async function resolvePlaylist(id, onFresh = null) {
  try {
    return { playlist: await getFast(`/v1/playlists/${id}`, {}, onFresh), listable: true };
  } catch (error) {
    if (!isDenied(error)) throw error;
    const saved = await findPlaylist(id).catch((libraryError) => {
      log(`bibliothèque indisponible : ${describe(libraryError)}`);
      return null;
    });
    const pin = saved ? null : findPinned(id);
    const card = pin ? await loadPinnedDetails(id).catch(() => null) : null;
    const known = saved ?? (pin && { name: card?.name ?? pin.name, images: card?.images ?? [], owner: { display_name: PINNED_META } });
    if (!known) throw error;
    log(`playlist refusée (${error.status}) : en-tête repris de ${saved ? 'la bibliothèque' : 'l’épingle'}`);
    return { playlist: { ...known, uri: `spotify:playlist:${id}` }, listable: false };
  }
}

const ROUTE_STACK_LIMIT = 50;
const SUGGESTION_BATCH = 12;

// Squelette de la vue qui arrive, aux formes de son contenu : il n'apparaît qu'après un court délai (CSS),
// pour qu'une vue servie par le cache ne clignote pas.
const GRID_VIEWS = new Set(['home', 'playlists', 'archives', 'albums', 'artists', 'shows', 'search']);
const LIST_VIEWS = new Set(['liked', 'playlist', 'album', 'artist', 'recent', 'episodes', 'show', 'radio', 'rewind', 'profile']);
const SKELETON_CARDS = 10;
const SKELETON_TRACKS = 12;
const BACKGROUND_PARTS = '.view-backdrop, .home-backdrop';

function viewSkeleton(name) {
  const grid = GRID_VIEWS.has(name);
  if (!grid && !LIST_VIEWS.has(name)) return null;
  const headPart = el('div', { class: `view-skeleton-head${name === 'artist' || name === 'profile' ? ' is-round' : ''}${grid ? ' is-bare' : ''}` }, [el('i'), el('div', {}, [el('span'), el('span'), el('span')])]);
  const body = grid
    ? el('div', { class: 'view-skeleton-cards' }, Array.from({ length: SKELETON_CARDS }, () => el('div', {}, [el('i'), el('span'), el('span')])))
    : el('div', { class: 'view-skeleton-rows' }, Array.from({ length: SKELETON_TRACKS }, () => el('div', {}, [el('i'), el('div', {}, [el('span'), el('span')]), el('span')])));
  return el('div', { class: 'view-skeleton', attrs: { 'aria-hidden': 'true' } }, [headPart, body]);
}

// Le squelette s'efface dès que la vraie vue pose son contenu ; une en-tête posée seule ne garde que les lignes.
function holdSkeleton(view, skeleton) {
  if (!skeleton) return () => {};
  view.append(skeleton);
  const observer = new MutationObserver((records) => {
    for (const node of records.flatMap((record) => [...record.addedNodes])) {
      if (node === skeleton || !(node instanceof Element) || node.matches(BACKGROUND_PARTS)) continue;
      if (node.matches('.view-head')) {
        skeleton.firstElementChild?.remove();
        view.append(skeleton);
        continue;
      }
      done();
      return;
    }
  });
  function done() {
    observer.disconnect();
    skeleton.remove();
  }
  observer.observe(view, { childList: true });
  return done;
}

// La zone de survol reste dans la vue pour que la molette continue à défiler au bord.
function mountScrollbar(main, view) {
  const thumb = el('div', { class: 'main-scroll-thumb' });
  const edge = el('div', { class: 'main-scroll-edge' }, [thumb]);
  main.prepend(el('div', { class: 'main-scroll', attrs: { 'aria-hidden': 'true' } }, [edge]));
  let range = 0;
  let travel = 0;
  let grab = 0;

  function paint() {
    if (range > 0) thumb.style.transform = `translateY(${travel * main.scrollTop / range}px)`;
  }
  const resize = new ResizeObserver(() => {
    const height = main.clientHeight;
    const track = height - 56; // 28 px de chaque côté pour les angles et la barre de titre.
    range = main.scrollHeight - height;
    edge.hidden = range <= 0 || track <= 36;
    if (edge.hidden) return;
    const size = Math.max(36, track * height / main.scrollHeight);
    travel = track - size;
    edge.style.height = `${track}px`;
    thumb.style.height = `${size}px`;
    paint();
  });
  resize.observe(main);
  resize.observe(view);
  main.addEventListener('scroll', paint);

  function drag(event) {
    if (!edge.hasPointerCapture(event.pointerId) || !travel) return;
    const y = event.clientY - edge.getBoundingClientRect().top - grab;
    main.scrollTo({ top: y * range / travel, behavior: 'instant' });
  }
  edge.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    const box = thumb.getBoundingClientRect();
    grab = event.target === thumb ? event.clientY - box.top : box.height / 2;
    edge.setPointerCapture(event.pointerId);
    edge.classList.add('is-dragging');
    drag(event);
  });
  edge.addEventListener('pointermove', drag);
  edge.addEventListener('lostpointercapture', () => edge.classList.remove('is-dragging'));
  return () => {
    resize.disconnect();
    main.removeEventListener('scroll', paint);
  };
}

export function createRouter(main, { toast, onRouteChange, onLogout }) {
  let renderToken = 0;
  let currentRoute = null;
  let namedContext = null;
  const saveButtons = new Map();
  const watchers = new Set();
  const cleanups = [];
  const past = [];
  const ahead = [];
  // Une lecture lancée depuis la page d'une playlist, d'un artiste, des likés ou des épisodes fait remonter cet élément dans la liste.
  player.onPlayRequest((contextUri) => {
    const key = contextKey(contextUri) ?? routeKey(currentRoute);
    if (key) markRecent(key);
  });

  const isStale = (token) => token !== renderToken;
  const report = (error) => toast(error.message ?? String(error));
  const menus = createMenus({
    navigate: (route) => navigate(route),
    toast,
    currentRoute: () => currentRoute,
    reload: () => navigate(currentRoute),
    playLiked: (shuffle) => playLiked(shuffle),
  });

  function onLeave(cleanup) {
    cleanups.push(cleanup);
  }

  // Les vues écoutent à travers l'abonnement unique du routeur, vidé à chaque navigation.
  function watchPlayer(listener) {
    watchers.add(listener);
    onLeave(() => watchers.delete(listener));
    listener(player.getState());
  }

  function rememberContextName({ context }) {
    const key = context?.uri ? `${context.uri} ${context.name ?? ''}` : null;
    if (key === namedContext) return;
    namedContext = key;
    const id = key && playlistIdFromUri(context.uri);
    if (!id) return;
    if (context.name) learnName(id, context.name);
    refreshPeek(id, context.uri);
  }

  function learnName(id, learned) {
    const name = renamePinned(id, learned);
    if (!name) return;
    log('épingle : nom repris du contexte de lecture');
    for (const node of main.querySelectorAll(`[data-playlist-name="${id}"]`)) node.textContent = name;
  }

  // Une playlist Spotify vraiment écoutée : sa file est lisible sans rien interrompre, l'aperçu est renouvelé au passage.
  function refreshPeek(id, uri) {
    if (!id || !isSpotifyGenerated(id) || readPeek(id)) return;
    setTimeout(async () => {
      try {
        const found = await player.readContextQueue(uri);
        if (found && writePeek(id, found.tracks)) log(`aperçu renouvelé pendant l'écoute : ${found.tracks.length} titres`);
      } catch (error) {
        log(`aperçu non renouvelé : ${describe(error)}`);
      }
    }, QUEUE_REFRESH_DELAY_MS);
  }

  function markCurrent() {
    const { track, paused } = player.getState();
    main.classList.toggle('is-playing', Boolean(track) && !paused);
    for (const row of main.querySelectorAll('.track[data-uri], .mini-track[data-uri]')) {
      const uri = row.dataset.uri;
      row.classList.toggle('is-current', Boolean(track) && (uri === track.uri || uri === track.linkedUri));
    }
  }

  const toArtist = (id) => navigate({ name: 'artist', id });

  function link(text, route) {
    return el('button', {
      class: 'link',
      text,
      on: {
        click: (event) => {
          event.stopPropagation();
          navigate(route);
        },
      },
    });
  }

  function paintSaved(uri, liked) {
    for (const button of saveButtons.get(uri) ?? []) {
      if (!button.dataset.busy) showSaved(button, liked);
    }
  }

  // Un appel groupé par lot de lignes affichées, jamais un appel par ligne.
  async function syncSaved(tracks) {
    const uris = tracks.map((track) => track.uri).filter((uri) => saveButtons.has(uri));
    if (uris.length === 0) return;
    try {
      for (const [uri, liked] of await loadSaved(uris)) paintSaved(uri, liked);
    } catch (error) {
      log(`likes des lignes indisponibles : ${describe(error)}`);
    }
  }

  // Trois points au survol : ouvre le même menu que le clic droit, à l'endroit du bouton.
  function rowMore() {
    return el('button', {
      class: 'row-more',
      attrs: { type: 'button', title: MORE_LABEL, 'aria-label': MORE_LABEL, 'aria-haspopup': 'menu' },
      on: {
        click: (event) => {
          event.stopPropagation();
          const box = event.currentTarget.getBoundingClientRect();
          event.currentTarget.closest('.track').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left, clientY: box.bottom }));
        },
        keydown: (event) => event.stopPropagation(),
        dblclick: (event) => event.stopPropagation(),
      },
    }, [icon('more', 18)]);
  }

  function rowSave(track, liked) {
    if (!track.uri?.startsWith(TRACK_URI_PREFIX)) return el('span', { class: 'row-save' });
    const button = menus.saveButton(track, { className: 'row-save', size: SAVE_ICON });
    if (liked) showSaved(button, true);
    if (!saveButtons.has(track.uri)) saveButtons.set(track.uri, new Set());
    saveButtons.get(track.uri).add(button);
    return button;
  }

  function trackRow(track, { index, number, showCover, showAlbum, onPlay, liked = false, context = null, action = null }) {
    const playable = track.is_playable !== false && !track.is_local;
    const bars = el('span', { class: 'bars' }, [el('i'), el('i'), el('i')]);
    const indexCell = el('span', { class: 'track-index' }, [el('span', { class: 'number', text: String(number) }), icon('play', 14), bars]);
    const text = el('span', { class: 'track-text' }, [
      el('div', { class: 'track-name', text: track.name }),
      el('div', { class: 'track-artist' }, artistLinks(track.artists, toArtist)),
    ]);
    const mainCell = el('span', { class: 'track-main' }, [showCover ? cover(track.album?.images, COVER_ROW) : null, text]);
    const albumCell = el('span', { class: 'track-album' }, showAlbum && track.album ? [link(track.album.name, { name: 'album', id: track.album.id })] : []);
    const row = el('div', {
      class: playable ? 'track' : 'track is-unplayable',
      attrs: { 'data-uri': track.uri, role: 'button', tabindex: playable ? '0' : null },
    }, [indexCell, mainCell, albumCell, action ?? rowSave(track, liked), el('span', { class: 'track-time' }, [el('span', { class: 'track-duration', text: formatDuration(track.duration_ms) }), rowMore()])]);
    row.style.setProperty('--i', index);
    menus.track(row, track, context);
    if (playable) {
      const start = () => {
        if (row.classList.contains('is-current')) return onPlay();
        player.announce(track);
        return onPlay();
      };
      row.addEventListener('click', start);
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && event.target === row) start();
      });
    }
    return row;
  }

  // Liste de titres rendue par tranches. Sans recherche ni tri, les pages suivantes sont chargées quand la fin approche ;
  // avec, toute la liste est chargée d'abord (dans la limite de FULL_LOAD_MAX) pour que le résultat porte sur l'ensemble.
  function trackList(view, token, { load, loadCached = null, playTrack, showCover = true, showAlbum = true, allSaved = false, context = null, addedAt = null, sort: initialSort = DEFAULT_SORT, reorder = null, onGrow = null, loadEverything = null }) {
    const entries = [];
    const rowEntries = new WeakMap();
    let aligned = true;
    let moving = false;
    let filling = false;
    let markComplete;
    const complete = new Promise((resolve) => {
      markComplete = resolve;
    });
    const status = el('p', { class: 'list-status', attrs: { role: 'status' } });
    const list = el('div', { class: 'tracks' });
    const empty = el('p', { class: 'empty', text: EMPTY_LIST });
    const sentinel = el('div', { class: 'sentinel' });
    empty.hidden = true;
    view.append(status, list, empty, sentinel);
    let shown = entries;
    let rendered = 0;
    let offset = 0;
    let done = false;
    let loading = null;
    let query = '';
    let filter = null;
    let sort = { ...initialSort };
    let applied = 0;
    // Pages affichées depuis la mémoire : elles sont relues auprès de Spotify une fois la liste à l'écran.
    let fromMemory = false;
    let verifying = null;
    let adopted = false;

    const isDerived = () => query !== '' || filter !== null || !isDefaultSort(sort);
    const allTracks = () => entries.map((entry) => entry.track);

    function say(text, busy = false) {
      status.textContent = text;
      status.classList.toggle('is-busy', busy);
    }

    async function readPage() {
      // Tant que rien n'a été relu, la suite vient de la mémoire elle aussi : mélanger les deux sources décalerait les rangs.
      const known = loadCached && !verifying ? await loadCached(offset) : null;
      const page = known ?? await load(offset);
      if (isStale(token)) return;
      fromMemory ||= Boolean(known);
      const kept = page.tracks.filter(Boolean);
      // Un élément écarté (épisode, titre indisponible) décale les rangs : le rang affiché ne vaut plus position dans la playlist.
      if (kept.length !== page.size) aligned = false;
      for (const track of kept) entries.push({ track, position: entries.length, addedAt: addedAt?.(track) ?? null });
      offset += page.size;
      done = !page.hasMore;
      onGrow?.(allTracks());
    }

    function loadPage() {
      if (done) return Promise.resolve();
      loading ??= (verifying ?? Promise.resolve()).then(readPage).finally(() => {
        loading = null;
      });
      return loading;
    }

    // Remplace la liste par celle de Spotify en gardant les lignes des titres toujours présents.
    function swap(fresh, size, hasMore) {
      const pool = new Map();
      for (const entry of entries) {
        const twins = pool.get(entry.track.uri);
        if (twins) twins.push(entry);
        else pool.set(entry.track.uri, [entry]);
      }
      const next = fresh.map((track) => pool.get(track.uri)?.shift() ?? { track, position: 0, addedAt: addedAt?.(track) ?? null, isNew: true });
      const gone = [...pool.values()].flat().filter((entry) => entry.row?.isConnected);
      const tops = new Map(next.filter((entry) => entry.row?.isConnected).map((entry) => [entry, entry.row.getBoundingClientRect().top]));
      const settle = () => {
        if (isStale(token)) return;
        entries.splice(0, entries.length, ...next);
        offset = size;
        done = !hasMore;
        renumber();
        rebuild(true);
        onGrow?.(allTracks());
        const placed = next.filter((entry) => entry.row?.isConnected);
        const shifts = placed.map((entry) => (tops.has(entry) ? tops.get(entry) - entry.row.getBoundingClientRect().top : 0));
        placed.forEach((entry, index) => {
          if (reducedMotion.matches) return;
          if (entry.isNew) entry.row.animate([{ opacity: 0, transform: `translateX(-${SWAP_SLIDE_PX}px)` }, { opacity: 1, transform: 'none' }], SWAP_TIMING);
          else if (Math.abs(shifts[index]) > 1) entry.row.animate([{ transform: `translateY(${shifts[index]}px)` }, { transform: 'none' }], SWAP_TIMING);
        });
        for (const entry of next) entry.isNew = false;
      };
      if (gone.length === 0 || reducedMotion.matches) {
        settle();
        return;
      }
      for (const entry of gone) {
        entry.row.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateX(${SWAP_SLIDE_PX}px)` }], { duration: SWAP_LEAVE_MS, easing: 'ease-out', fill: 'forwards' });
      }
      setTimeout(settle, SWAP_LEAVE_MS);
    }

    async function verify() {
      const until = offset;
      const fresh = [];
      let size = 0;
      let hasMore = true;
      // Au moins une page : une liste gardée vide (lue pendant son remplissage) ne serait sinon jamais relue.
      do {
        const page = await load(size);
        if (isStale(token)) return;
        fresh.push(...page.tracks.filter(Boolean));
        size += page.size;
        hasMore = page.hasMore && page.size > 0;
      } while (size < until && hasMore);
      const same = fresh.length === entries.length && fresh.every((track, index) => track.uri === entries[index].track.uri);
      // Pendant un déplacement à la souris, la liste n'est pas remaniée sous le pointeur : elle le sera à la prochaine ouverture.
      if (same || moving || adopted) return;
      log(`liste mise à jour : ${entries.length} titres en mémoire, ${fresh.length} chez Spotify`);
      swap(fresh, size, hasMore);
    }

    function renumber() {
      entries.forEach((entry, position) => {
        entry.position = position;
      });
    }

    function rowOf(entry, index) {
      if (!entry.row) {
        entry.label = entry.track.track_number && !showAlbum ? entry.track.track_number : null;
        entry.row = trackRow(entry.track, {
          index,
          number: '',
          showCover,
          showAlbum,
          liked: allSaved,
          context,
          // Avec un filtre de style, la lecture enchaîne sur les titres gardés, pas sur toute la liste.
          onPlay: () => {
            const pool = filter ? shown : entries;
            playTrack(entry.track, pool.indexOf(entry), pool.map((other) => other.track)).catch(report);
          },
        });
        entry.number = entry.row.querySelector('.number');
        rowEntries.set(entry.row, entry);
      }
      return entry.row;
    }

    function renderMore() {
      const chunk = shown.slice(rendered, rendered + RENDER_CHUNK);
      const fresh = chunk.filter((entry) => !entry.row);
      chunk.forEach((entry, index) => {
        const row = rowOf(entry, index);
        entry.number.textContent = String(isDerived() || !entry.label ? rendered + index + 1 : entry.label);
        list.append(row);
      });
      rendered += chunk.length;
      if (!allSaved) syncSaved(fresh.map((entry) => entry.track));
      markCurrent();
      if (done && rendered >= shown.length) markComplete();
    }

    function matches(entry) {
      entry.haystack ??= normalize([entry.track.name, artistNames(entry.track.artists), entry.track.album?.name].filter(Boolean).join(' '));
      return query.split(/\s+/).every((word) => entry.haystack.includes(word));
    }

    function derive() {
      if (!isDerived()) return entries;
      const kept = entries.filter((entry) => (!query || matches(entry)) && (!filter || filter(entry.track)));
      const compare = SORTERS[sort.key];
      const direction = sort.desc ? -1 : 1;
      return kept.sort((first, second) => ((compare?.(first, second) ?? 0) || first.position - second.position) * direction);
    }

    // « keep » repose autant de lignes qu'avant : après un ajout, un retrait ou un déplacement, la liste ne doit pas se replier sous le défilement.
    function rebuild(keep = false) {
      const wanted = keep ? rendered : 0;
      shown = derive();
      rendered = 0;
      // Les lignes déjà construites sont reposées : leur animation d'entrée ne doit pas rejouer à chaque frappe.
      list.classList.add('is-settled');
      list.replaceChildren();
      do renderMore(); while (rendered < Math.min(wanted, shown.length));
      empty.textContent = query || filter ? EMPTY_FILTER : EMPTY_LIST;
      empty.hidden = shown.length > 0;
    }

    // Toute la liste fournie d'un coup (index local) : les lignes déjà posées sont gardées, les ajouts plus récents que l'index restent en tête.
    function adopt(all) {
      const known = new Map(entries.map((entry) => [entry.track.uri, entry]));
      const listed = new Set(all.map((track) => track.uri));
      const next = [
        ...entries.filter((entry) => !listed.has(entry.track.uri)),
        ...all.map((track) => known.get(track.uri) ?? { track, position: 0, addedAt: addedAt?.(track) ?? null }),
      ];
      entries.splice(0, entries.length, ...next);
      renumber();
      offset = entries.length;
      done = true;
      adopted = true;
      onGrow?.(allTracks());
    }

    async function loadAll() {
      if (loadEverything && !done) {
        say('Chargement de toute la liste…', true);
        const all = await loadEverything();
        if (isStale(token)) return;
        if (all?.length) {
          adopt(all);
          say('');
          return;
        }
      }
      while (!done && entries.length < FULL_LOAD_MAX) {
        say(`Chargement de toute la playlist… ${entries.length} titres`, true);
        await loadPage();
        if (isStale(token)) return;
      }
      say(done ? '' : `Recherche et tri limités aux ${FULL_LOAD_MAX} premiers titres.`);
    }

    async function apply() {
      const run = ++applied;
      if (isDerived() && !done) {
        rebuild();
        await loadAll();
        if (isStale(token) || run !== applied) return;
      }
      if (!isDerived()) say('');
      rebuild();
    }

    async function advance() {
      if (rendered >= shown.length && !isDerived()) {
        while (!done && rendered >= entries.length) {
          await loadPage();
          if (isStale(token)) return;
        }
      }
      if (rendered < shown.length) renderMore();
    }

    // L'observateur ne prévient qu'aux changements : si la fin reste proche après une tranche, la suivante est posée sans l'attendre.
    async function fillAhead() {
      if (filling) return;
      filling = true;
      try {
        let before;
        do {
          before = rendered;
          await advance();
        } while (!isStale(token) && rendered > before && sentinel.getBoundingClientRect().top < main.getBoundingClientRect().bottom + ADVANCE_MARGIN);
      } finally {
        filling = false;
      }
    }

    async function start() {
      await loadPage();
      if (isStale(token)) return;
      if (isDerived()) {
        await apply();
        if (isStale(token)) return;
      } else {
        renderMore();
        empty.hidden = entries.length > 0;
      }
      const watcher = new IntersectionObserver((changes) => {
        if (changes.some((change) => change.isIntersecting)) fillAhead().catch(report);
      }, { root: main, rootMargin: `${ADVANCE_MARGIN}px` });
      watcher.observe(sentinel);
      onLeave(() => watcher.disconnect());
      if (fromMemory) {
        verifying = verify().catch((error) => log(`liste non vérifiée (${error.status ?? error.name})`));
      }
    }

    const run = (pending) => pending.catch((error) => {
      say('');
      report(error);
    });

    function shift(from, to) {
      entries.splice(to, 0, entries.splice(from, 1)[0]);
      renumber();
      rebuild(true);
    }

    // Déplacement appliqué tout de suite à l'écran, annulé si Spotify le refuse.
    async function move(from, to) {
      if (moving || from === to || from < 0 || to < 0 || to >= entries.length) return;
      moving = true;
      const moved = entries[from];
      shift(from, to);
      try {
        await reorder(from, to);
      } catch (error) {
        log(`réordonnancement refusé (${error.status ?? error.name})`);
        const back = entries.indexOf(moved);
        if (back !== -1 && !isStale(token)) shift(back, from);
        toast(REORDER_ERROR);
      } finally {
        moving = false;
      }
    }

    function refuseReorder() {
      if (!reorder || (aligned && !isDerived())) return false;
      toast(aligned ? REORDER_NEEDS_CUSTOM : REORDER_UNALIGNED);
      return true;
    }

    // Glisser-déposer au pointeur plutôt qu'avec l'API drag HTML5, que la webview réserve au dépôt de fichiers.
    function watchReorder() {
      let drag = null;
      const unmark = () => drag?.over?.classList.remove('drop-before', 'drop-after');

      function finish() {
        unmark();
        clearInterval(drag.scroller);
        drag.row.classList.remove('is-dragging');
        list.classList.remove('is-reordering');
        if (list.hasPointerCapture(drag.pointer)) list.releasePointerCapture(drag.pointer);
        drag = null;
      }

      function aim() {
        const bounds = list.getBoundingClientRect();
        const over = document.elementFromPoint(bounds.left + bounds.width / 2, drag.y)?.closest('.track');
        unmark();
        drag.over = over && list.contains(over) && over !== drag.row ? over : null;
        if (!drag.over) return;
        const box = drag.over.getBoundingClientRect();
        drag.after = drag.y > box.top + box.height / 2;
        drag.over.classList.add(drag.after ? 'drop-after' : 'drop-before');
      }

      function autoScroll() {
        const frame = main.getBoundingClientRect();
        const step = drag.y < frame.top + DRAG_EDGE ? -DRAG_SCROLL_STEP : drag.y > frame.bottom - DRAG_EDGE ? DRAG_SCROLL_STEP : 0;
        if (step === 0) return;
        main.scrollBy({ top: step, behavior: 'instant' });
        aim();
      }

      list.addEventListener('pointerdown', (event) => {
        const row = event.target.closest('.track');
        if (event.button !== 0 || !row || event.target.closest('button, a')) return;
        drag = { row, startY: event.clientY, y: event.clientY, pointer: event.pointerId, active: false, over: null, after: false, scroller: null };
      });
      list.addEventListener('pointermove', (event) => {
        if (!drag || event.pointerId !== drag.pointer) return;
        drag.y = event.clientY;
        if (!drag.active) {
          if (Math.abs(drag.y - drag.startY) < DRAG_THRESHOLD) return;
          if (moving || refuseReorder()) {
            drag = null;
            return;
          }
          drag.active = true;
          drag.scroller = setInterval(autoScroll, 16);
          list.setPointerCapture(drag.pointer);
          drag.row.classList.add('is-dragging');
          list.classList.add('is-reordering');
        }
        aim();
      });
      list.addEventListener('pointerup', () => {
        if (!drag) return;
        const { active, row, over, after } = drag;
        if (!active) {
          drag = null;
          return;
        }
        finish();
        // Le clic qui suit le relâchement lancerait la lecture du titre déplacé.
        const swallow = (event) => event.stopPropagation();
        list.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => list.removeEventListener('click', swallow, { capture: true }));
        if (!over) return;
        const from = entries.indexOf(rowEntries.get(row));
        const slot = entries.indexOf(rowEntries.get(over)) + (after ? 1 : 0);
        move(from, slot > from ? slot - 1 : slot);
      });
      list.addEventListener('pointercancel', () => {
        if (drag?.active) finish();
        else drag = null;
      });
      list.addEventListener('keydown', (event) => {
        const direction = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
        const entry = rowEntries.get(event.target);
        if (!event.altKey || direction === 0 || !entry) return;
        event.preventDefault();
        if (moving || refuseReorder()) return;
        move(entry.position, entry.position + direction).then(() => entry.row.focus());
        entry.row.focus();
      });
    }

    if (reorder) watchReorder();

    return {
      ready: start(),
      complete,
      all: allTracks,
      append(track) {
        entries.push({ track, position: entries.length, addedAt: new Date().toISOString() });
        offset += 1;
        rebuild(true);
      },
      setQuery(text) {
        const next = normalize(text.trim());
        if (next === query) return;
        query = next;
        run(apply());
      },
      setSort(next) {
        sort = { ...next };
        run(apply());
      },
      setFilter(next) {
        filter = next;
        run(apply());
      },
      // Le filtre dépend de données arrivées après coup (styles des artistes) : la liste est recalculée sans bouger le défilement.
      refilter() {
        if (filter) rebuild(true);
      },
      shown: () => shown.map((entry) => entry.track),
      // Toute la liste, chargée si besoin, dans l'ordre et avec le filtre affichés.
      async whole() {
        if (!done) {
          await loadAll();
          if (!isStale(token)) rebuild(true);
        }
        return shown.map((entry) => entry.track);
      },
      // Retire toutes les lignes de ce titre : la suppression par URI vise chacune de ses occurrences.
      removeUri(uri) {
        const kept = entries.filter((entry) => entry.track.uri !== uri);
        offset -= entries.length - kept.length;
        entries.splice(0, entries.length, ...kept);
        renumber();
        rebuild(true);
      },
    };
  }

  // Puces de styles au-dessus d'une liste : elles apparaissent à mesure que les styles des artistes sont connus.
  function styleBar(token, { onPick, onNew }) {
    const row = el('div', { class: 'thumb-row liked-styles', attrs: { role: 'group', 'aria-label': 'Filtrer par style' } });
    const chips = new Map();
    const tried = new Set();
    let tracks = [];
    let picked = null;
    let reading = false;
    let order = '';
    const arrow = (side, label) => el('button', { class: `liked-styles-arrow is-${side}`, attrs: { type: 'button', title: label, 'aria-label': label }, on: { click: () => row.scrollBy({ left: (side === 'left' ? -1 : 1) * row.clientWidth * STYLE_PAGE, behavior: 'smooth' }) } }, [icon('chevron', 16)]);
    const back = arrow('left', 'Styles précédents');
    const forth = arrow('right', 'Styles suivants');
    const wrap = el('div', { class: 'liked-styles-wrap' }, [back, row, forth]);
    wrap.hidden = true;

    // Une flèche ne reste que tant qu'il y a encore des puces de son côté.
    function showArrows() {
      back.classList.toggle('is-off', row.scrollLeft <= 1);
      forth.classList.toggle('is-off', row.scrollLeft + row.clientWidth >= row.scrollWidth - 1);
    }
    row.addEventListener('scroll', showArrows, { passive: true });
    const sized = new ResizeObserver(showArrows);
    sized.observe(row);
    onLeave(() => sized.disconnect());

    // Glisser à la souris fait défiler la ligne ; le clic qui suit ne choisit pas de style.
    row.addEventListener('pointerdown', (down) => {
      if (down.button !== 0 || down.pointerType !== 'mouse') return;
      const from = row.scrollLeft;
      let dragging = false;
      const move = (event) => {
        if (!dragging && Math.abs(event.clientX - down.clientX) < DRAG_THRESHOLD) return;
        dragging = true;
        row.classList.add('is-dragging');
        row.scrollLeft = from - (event.clientX - down.clientX);
      };
      const stop = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', stop);
        window.removeEventListener('pointercancel', stop);
        row.classList.remove('is-dragging');
        if (!dragging) return;
        const swallow = (event) => event.stopPropagation();
        row.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => row.removeEventListener('click', swallow, { capture: true }));
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', stop);
      window.addEventListener('pointercancel', stop);
    });

    function chipOf(style) {
      if (!chips.has(style.id)) {
        const count = el('span', { class: 'liked-styles-count' });
        chips.set(style.id, { count, node: el('button', { class: 'thumb-choice', attrs: { type: 'button', 'aria-pressed': 'false' }, on: { click: () => pick(style.id) } }, [el('span', { text: style.label }), count]) });
      }
      return chips.get(style.id);
    }

    function show() {
      const counts = new Map();
      for (const track of tracks) for (const id of stylesOf(track)) counts.set(id, (counts.get(id) ?? 0) + 1);
      // Les styles les plus présents d'abord : le nombre de titres dit tout de suite ce qui domine.
      const present = STYLES.filter((style) => counts.has(style.id) || style.id === picked).sort((first, second) => (counts.get(second.id) ?? 0) - (counts.get(first.id) ?? 0));
      for (const style of present) {
        const chip = chipOf(style);
        chip.node.setAttribute('aria-pressed', String(style.id === picked));
        chip.count.textContent = (counts.get(style.id) ?? 0).toLocaleString('fr-FR');
      }
      const nextOrder = present.map((style) => style.id).join(' ');
      if (nextOrder !== order) {
        order = nextOrder;
        row.replaceChildren(...present.map((style) => chips.get(style.id).node));
      }
      wrap.hidden = present.length === 0;
      showArrows();
    }

    function pick(id) {
      picked = picked === id ? null : id;
      show();
      onPick(picked);
    }

    const unread = () => {
      const artists = new Map();
      for (const track of tracks) {
        const artist = track.artists?.[0];
        if (artist?.id && artist.name && !hasGenres(artist) && !tried.has(artist.id)) artists.set(artist.id, { id: artist.id, name: artist.name });
      }
      return [...artists.values()];
    };

    async function read() {
      if (reading) return;
      reading = true;
      let refusals = 0;
      try {
        for (let left = unread(); left.length > 0 && !isStale(token); left = unread()) {
          const batch = left.slice(0, STYLE_BATCH);
          for (const artist of batch) tried.add(artist.id);
          const changed = await fetchGenres(batch, () => isStale(token));
          if (isStale(token)) return;
          // Aucun artiste du lot n'a répondu : le service freine. On attend avant de les redemander, et on s'arrête s'il insiste.
          if (!batch.some(hasGenres)) {
            refusals += 1;
            if (refusals > STYLE_RETRIES) return;
            for (const artist of batch) tried.delete(artist.id);
            await new Promise((resolve) => setTimeout(resolve, STYLE_PAUSE_MS));
            continue;
          }
          refusals = 0;
          if (changed) {
            show();
            onNew();
          }
        }
      } finally {
        reading = false;
      }
    }

    return {
      nodes: [wrap],
      picked: () => picked,
      feed(all) {
        tracks = all;
        show();
        read().catch((error) => log(`styles : lecture interrompue (${error.name})`));
      },
    };
  }

  const queueFrom = (tracks, position) => tracks.slice(position, position + QUEUE_WINDOW).map((track) => track.uri);
  // En aléatoire, le titre choisi part d'abord puis toute la liste est mélangée, pas seulement ses voisins.
  const playQueue = (track, position, tracks) => player.play({ uris: player.shuffleFor(null) ? shuffledAfter(track.uri, tracks.map((entry) => entry.uri)) : queueFrom(tracks, position) });

  // Toute la bibliothèque locale des likes est mélangée, pas seulement quelques pages tirées au sort.
  async function shuffleLiked(total) {
    const local = ((await likedLibrary()) ?? []).map((track) => track.uri).filter(Boolean);
    let uris = local;
    if (uris.length === 0) {
      const lastOffset = Math.max(0, total - PAGE_SIZE);
      const offsets = new Set(Array.from({ length: LIKED_SHUFFLE_PAGES }, () => Math.floor(Math.random() * (lastOffset + 1))));
      const pages = await Promise.all([...offsets].map((offset) => get('/v1/me/tracks', { limit: PAGE_SIZE, offset })));
      uris = pages.flatMap((page) => page.items.map((entry) => entry.track?.uri)).filter(Boolean);
    }
    if (uris.length === 0) return;
    await player.play({ uris: shuffled([...new Set(uris)]).slice(0, QUEUE_WINDOW), source: LIKED_SOURCE });
  }

  async function playLiked(shuffle) {
    const first = await get('/v1/me/tracks', { limit: PAGE_SIZE, offset: 0 });
    if (shuffle) {
      await shuffleLiked(first.total);
      return;
    }
    const uris = first.items.map((entry) => entry.track?.uri).filter(Boolean);
    if (uris.length) await player.play({ uris, source: LIKED_SOURCE });
  }

  function barButton(name, label, onClick, extraClass = '') {
    return el('button', {
      class: `bar-button ${extraClass}`.trim(),
      attrs: { type: 'button', title: label, 'aria-label': label },
      on: { click: () => Promise.resolve(onClick()).catch(report) },
    }, [icon(name, BAR_ICON)]);
  }

  // Sur une page, le bouton montre l'aléatoire retenu pour cette source ; il ne pilote le lecteur que si elle joue.
  function shuffleToggle(source = null) {
    const playingHere = () => !source || player.isPlayingSource(source);
    const toggle = () => {
      if (playingHere()) return cycleShuffle();
      // Mêmes trois états que dans la barre : coupé, aléatoire, aléatoire avec recommandations.
      if (!player.shuffleFor(source)) {
        setSmart(false);
        player.setShuffleFor(source, true);
      } else if (!isSmartEnabled()) {
        setSmart(true);
      } else {
        setSmart(false);
        player.setShuffleFor(source, false);
      }
      paint();
      return null;
    };
    const button = barButton('shuffle', 'Lecture aléatoire', toggle, 'has-dot');
    button.append(el('span', { class: 'control-spark', attrs: { 'aria-hidden': 'true' } }, [icon('sparkle', 9)]));
    function paint() {
      const here = playingHere();
      const shuffle = here ? player.getState().shuffle : player.shuffleFor(source);
      const smart = here ? isSmartShuffle() : shuffle && isSmartEnabled();
      const label = here ? shuffleLabel() : smart ? 'Aléatoire avec recommandations' : shuffle ? 'Lecture aléatoire' : 'Lecture aléatoire coupée';
      button.classList.toggle('is-on', shuffle);
      button.classList.toggle('is-smart', smart);
      button.setAttribute('aria-pressed', String(shuffle));
      button.title = label;
      button.setAttribute('aria-label', label);
    }
    watchPlayer(paint);
    onLeave(onSmartShuffle(paint));
    return button;
  }

  // Barre d'actions d'un en-tête : lecture, aléatoire, bibliothèque, menu, puis les outils de liste à droite.
  // « entity » est { kind, value } pour une playlist, un album ou un artiste.
  function mixToggle() {
    const button = barButton('mix', 'Mix : enchaînements façon DJ', () => player.setMix(!player.getState().mix), 'has-dot');
    watchPlayer((state) => {
      button.classList.toggle('is-on', state.mix);
      button.setAttribute('aria-pressed', String(state.mix));
    });
    return button;
  }

  // Sur la page de ce qui est en train de jouer, le bouton devient lecture/pause au lieu de relancer depuis le début.
  function playToggle(onPlay, contextUri) {
    const button = el('button', { class: 'bar-play', attrs: { type: 'button' } });
    let current = false;
    let shown = null;
    button.addEventListener('click', () => Promise.resolve(current ? player.toggle() : onPlay()).catch(report));
    watchPlayer((state) => {
      current = Boolean(contextUri) && Boolean(state.track) && state.context?.uri === contextUri;
      const name = current && !state.paused ? 'pause' : 'play';
      if (name === shown) return;
      shown = name;
      const label = name === 'pause' ? 'Mettre en pause' : 'Lire';
      button.title = label;
      button.setAttribute('aria-label', label);
      const glyph = icon(name, 24);
      button.replaceChildren(glyph);
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) glyph.animate([{ opacity: 0, transform: 'scale(0.5) rotate(-30deg)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)' });
    });
    return button;
  }

  function actionBar({ onPlay, contextUri = null, source = contextUri, entity = null, library = false, mix = false, tools = [] }) {
    const more = entity && barButton('more', 'Plus d’actions', () => menus.openFor(more, entity.kind, entity.value));
    more?.setAttribute('aria-haspopup', 'menu');
    return el('div', { class: 'view-bar' }, [
      playToggle(onPlay, contextUri),
      shuffleToggle(source),
      mix ? mixToggle() : null,
      mix ? barButton('queue', 'Vue set du Mix', () => navigate({ name: 'set' })) : null,
      library ? menus.libraryButton(entity.kind, entity.value, 'bar-button') : null,
      more,
      el('div', { class: 'bar-tools' }, tools),
    ]);
  }

  // Loupe qui se déploie en champ. Échap ou un champ vide qui perd le focus la referme.
  function filterTool(onQuery, label = FILTER_LABEL) {
    let timer = null;
    const input = el('input', { attrs: { type: 'search', placeholder: label, 'aria-label': label, spellcheck: 'false', autocomplete: 'off', tabindex: '-1' } });
    const opener = barButton('search', label, () => {
      node.classList.add('is-open');
      opener.setAttribute('aria-expanded', 'true');
      input.tabIndex = 0;
      input.focus();
    });
    const node = el('div', { class: 'bar-filter' }, [opener, el('div', { class: 'bar-filter-field' }, [icon('search', 16), input])]);
    opener.setAttribute('aria-expanded', 'false');

    function close() {
      node.classList.remove('is-open');
      opener.setAttribute('aria-expanded', 'false');
      input.tabIndex = -1;
    }

    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => onQuery(input.value), FILTER_DEBOUNCE_MS);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      clearTimeout(timer);
      input.value = '';
      onQuery('');
      close();
      opener.focus();
    });
    input.addEventListener('blur', () => {
      if (!input.value) close();
    });
    onLeave(() => clearTimeout(timer));
    return node;
  }

  // Choisir à nouveau le critère actif ne change rien : le sens s'inverse par l'entrée dédiée.
  function sortTool(initial, onSort) {
    let sort = { ...initial };
    const label = el('span');
    const button = el('button', { class: 'bar-sort', attrs: { type: 'button', 'aria-haspopup': 'menu' } }, [label, icon('sort', 18)]);

    function show() {
      label.textContent = SORT_LABELS[sort.key];
      button.classList.toggle('is-on', !isDefaultSort(sort));
      button.setAttribute('aria-label', `Trier : ${SORT_LABELS[sort.key]}${sort.desc ? ', ordre inversé' : ''}`);
    }

    function choose(next) {
      sort = next;
      show();
      onSort(sort);
    }

    button.addEventListener('click', () => {
      if (isMenuAnchoredTo(button)) {
        closeMenus();
        return;
      }
      openMenu([
        { heading: 'Trier par' },
        ...SORT_KEYS.map((key) => ({ label: SORT_LABELS[key], checked: sort.key === key, onSelect: () => choose({ key, desc: sort.desc }) })),
        { separator: true },
        { label: 'Ordre inversé', checked: sort.desc, onSelect: () => choose({ key: sort.key, desc: !sort.desc }) },
      ], { label: SORT_MENU_LABEL, anchor: button, below: true });
    });
    show();
    return button;
  }

  // « art » ({ id, name }) désigne une playlist : son en-tête reçoit la miniature choisie, ou une vignette dessinée faute d'image.
  // Fond de l'en-tête : la pochette elle-même, très floutée, qui se fond dans le panneau.
  function coverBackdrop(frame, images) {
    const drawn = frame.matches('img') ? frame : frame.querySelector('img');
    const source = drawn?.currentSrc || drawn?.src || images?.findLast((image) => typeof image?.url === 'string' && image.url.startsWith('https://'))?.url;
    if (!source) return null;
    const node = el('div', { class: 'view-backdrop', attrs: { 'aria-hidden': 'true' } });
    node.append(blurredCover(source, { onReady: () => node.classList.add('is-ready'), onError: () => node.remove() }));
    return node;
  }

  // L'accueil n'a pas de pochette : son fond reprend celle du titre en cours, ou la couleur d'accent.
  function homeBackdrop() {
    const holder = el('div', { attrs: { 'aria-hidden': 'true' } });
    let shown;
    watchPlayer((state) => {
      const images = state.track?.album?.images;
      const key = images?.[0]?.url ?? '';
      if (key === shown) return;
      shown = key;
      const fromCover = key ? coverBackdrop(el('span'), images) : null;
      for (const previous of [...holder.children]) {
        if (!previous.classList.contains('is-ready')) previous.remove();
        else {
          // Sans animation (réduire les animations), transitionend ne vient jamais : le retrait de secours évite d'empiler les fonds.
          previous.addEventListener('transitionend', () => previous.remove(), { once: true });
          setTimeout(() => previous.remove(), BACKDROP_FADE_MS);
          previous.classList.remove('is-ready');
        }
      }
      holder.append(fromCover ?? el('div', { class: 'view-backdrop is-accent is-ready' }));
    });
    return holder;
  }

  // Durée totale à côté du nombre de titres : elle arrive après coup, sans retarder l'affichage de la page.
  function formatRuntime(ms) {
    const minutes = Math.round(ms / MS_PER_MIN);
    if (minutes < 60) return `${minutes} min`;
    const rest = minutes % 60;
    return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${Math.floor(minutes / 60)} h`;
  }

  function showRuntime(view, token, pending) {
    pending.then((ms) => {
      if (isStale(token) || !(ms > 0)) return;
      const meta = view.querySelector('.view-meta');
      if (!meta) return;
      meta.append(el('span', { class: 'view-runtime', text: ` · ${formatRuntime(ms)}` }));
    }, (error) => log(`durée indisponible : ${error?.status ?? error?.name}`));
  }

  const sumDurations = (tracks) => tracks.reduce((sum, track) => sum + (Number.isFinite(track?.duration_ms) ? track.duration_ms : 0), 0);

  // Une page légère par tranche de 50 (seulement les durées), gardée tant que la playlist ne change pas.
  async function playlistRuntime(id, snapshot, total) {
    const key = `${id}:${snapshot ?? ''}`;
    if (runtimes.has(key)) return runtimes.get(key);
    if (!Number.isFinite(total) || total <= 0 || total > RUNTIME_SCAN_MAX) return 0;
    const offsets = [];
    for (let offset = 0; offset < total; offset += PAGE_SIZE) offsets.push(offset);
    const pages = await Promise.all(offsets.map((offset) => get(`/v1/playlists/${id}/items`, { limit: PAGE_SIZE, offset, fields: RUNTIME_FIELDS })));
    const ms = sumDurations(pages.flatMap((page) => (page?.items ?? []).map((entry) => entry?.item ?? entry?.track)));
    runtimes.set(key, ms);
    return ms;
  }

  function head(view, { kind = null, title, meta, images, round = false, bar = null, aside = null, art = null, nameKey = null, onTitle = null, backdrop: backdropImages = null }) {
    const drawn = art ? playlistCover({ ...art, images }, COVER_HEAD) : null;
    const frame = drawn ?? (images !== undefined ? cover(images, COVER_HEAD, round ? 'cover is-round' : 'cover') : null);
    if (frame && round) frame.style.borderRadius = '50%';
    // La vignette des titres likés est un aplat : floutée, elle ne donne qu'une couleur unie.
    const backdrop = art?.id === LIKED_ID
      ? el('div', { class: 'view-backdrop is-liked is-ready', attrs: { 'aria-hidden': 'true' } })
      : frame ? coverBackdrop(frame, backdropImages ?? images) : null;
    if (backdrop) view.append(backdrop);
    view.append(el('header', { class: 'view-head' }, [
      frame,
      el('div', {}, [
        kind ? el('div', { class: 'view-kind', text: kind }) : null,
        onTitle
          ? el('h1', { class: 'view-title' }, [el('button', { class: 'title-edit', text: title, attrs: { type: 'button', title: EDIT_TITLE_LABEL }, on: { click: onTitle } })])
          : el('h1', { class: 'view-title', text: title, attrs: { 'data-playlist-name': nameKey } }),
        meta ? el('div', { class: 'view-meta', text: meta }) : null,
      ]),
      aside ? el('div', { class: 'view-head-aside' }, [aside]) : null,
    ]));
    if (bar) view.append(bar);
  }

  function card({ name, sub, artists = null, images, round = false, route, onOpen = null, attachMenu = null, art = null, size = COVER_CARD }, index) {
    const node = el('button', { class: round ? 'card is-round' : 'card', on: { click: () => (onOpen ? onOpen() : navigate(route)) } }, [
      art ? playlistCover({ ...art, images }, size) : cover(images, size),
      el('div', { class: 'card-name', text: name }),
      artists?.length ? el('div', { class: 'card-sub' }, artistLinks(artists, toArtist)) : sub ? el('div', { class: 'card-sub', text: sub }) : null,
    ]);
    node.style.setProperty('--i', index);
    attachMenu?.(node);
    return node;
  }

  // Ligne « N titres likés » d'une page artiste : le compte arrive après coup, un clic déplie la liste.
  function likedByArtist(view, token, artistId) {
    const holder = el('div', { class: 'liked-by' });
    view.append(holder);
    request('liked_by_artist', { artist_id: artistId }).then((found) => {
      if (isStale(token) || !holder.isConnected) return;
      const tracks = Array.isArray(found?.tracks) ? found.tracks.filter((track) => track?.uri) : [];
      if (found?.error) log(`artiste : titres likés indisponibles (${found.status ?? 'erreur'})`);
      if (tracks.length === 0) {
        holder.remove();
        return;
      }
      const partial = found.total > found.scanned ? ` parmi tes ${found.scanned} derniers likes` : '';
      const label = `${tracks.length} titre${tracks.length > 1 ? 's' : ''} liké${tracks.length > 1 ? 's' : ''}${partial}`;
      const list = el('div', { class: 'liked-by-list', attrs: { hidden: '' } });
      let filled = false;
      const toggle = el('button', { class: 'liked-by-toggle', attrs: { type: 'button', 'aria-expanded': 'false' }, on: {
        click: () => {
          const open = toggle.getAttribute('aria-expanded') !== 'true';
          toggle.setAttribute('aria-expanded', String(open));
          list.hidden = !open;
          if (!open || filled) return;
          filled = true;
          trackList(list, token, { allSaved: true, load: async () => ({ tracks, size: tracks.length, hasMore: false }), playTrack: playQueue });
        },
      } }, [el('span', { class: 'liked-by-mark' }, [icon('heartFilled', 16)]), el('span', { class: 'liked-by-label', text: label }), icon('chevron', 16)]);
      holder.append(toggle, list);
    }, (error) => {
      log(`artiste : titres likés indisponibles (${error.name})`);
      holder.remove();
    });
  }

  // Grille de bibliothèque avec sa loupe : le filtre masque les cartes sans refaire la page.
  // `header` : réglages de l'en-tête de page ; la recherche s'y place, sur la ligne du titre.
  function searchableCards(view, label, entries, emptyText, header) {
    const searchable = (text) => String(text ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
    const nodes = entries.map((entry, index) => ({ node: card(entry.item, index), text: searchable(entry.text) }));
    const none = el('p', { class: 'empty', text: 'Aucun résultat.' });
    none.hidden = true;
    head(view, { ...header, aside: el('div', { class: 'bar-tools' }, [filterTool((query) => {
      const words = searchable(query).split(/\s+/).filter(Boolean);
      let shown = 0;
      for (const { node, text } of nodes) {
        node.hidden = !words.every((word) => text.includes(word));
        if (!node.hidden) shown++;
      }
      none.hidden = shown > 0;
    }, label)]) });
    if (nodes.length === 0) view.append(el('p', { class: 'empty', text: emptyText }));
    view.append(el('div', { class: 'cards' }, nodes.map(({ node }) => node)), none);
  }

  // Tout en bas de l'accueil : des titres proches de tes goûts, chargés quand on arrive au bout, lot après lot.
  function suggestionsSection(view, token) {
    const grid = el('div', { class: 'cards' });
    const status = el('p', { class: 'suggestions-status', attrs: { role: 'status' } });
    const sentinel = el('div', { class: 'suggestions-sentinel', attrs: { 'aria-hidden': 'true' } });
    const loaded = [];
    let busy = false;
    let done = false;
    // Au-delà, le défilement infini empilerait des centaines de cartes et de pochettes jamais libérées.
    const SUGGESTION_MAX = 60;
    const add = (tracks) => {
      for (const track of tracks) {
        loaded.push(track);
        const node = card({
          name: track.name,
          artists: track.artists,
          images: track.album?.images ?? [],
          onOpen: () => player.play({ uris: loaded.map((known) => known.uri), offsetUri: track.uri }),
        }, loaded.length - 1);
        grid.append(node);
      }
    };
    const observer = new IntersectionObserver(async ([entry]) => {
      if (!entry?.isIntersecting || busy || done) return;
      busy = true;
      status.textContent = 'Recherche de recommandations…';
      try {
        const batch = await moreSuggestions(SUGGESTION_BATCH);
        if (isStale(token)) return observer.disconnect();
        add(batch.tracks);
        done = batch.done || loaded.length >= SUGGESTION_MAX;
        status.textContent = done && loaded.length === 0 ? 'Pas de recommandation pour l’instant.' : '';
      } catch (error) {
        log(`recommandations de l'accueil : ${describe(error)}`);
        status.textContent = 'Recommandations indisponibles pour l’instant.';
        done = true;
      } finally {
        busy = false;
      }
      if (done) observer.disconnect();
      // Encore à l'écran après ce lot (grand écran) : le suivant est demandé tout de suite.
      else if (sentinel.isConnected) {
        observer.unobserve(sentinel);
        observer.observe(sentinel);
      }
    }, { rootMargin: '0px 0px 120px 0px' });
    view.append(el('h2', { class: 'section-title', text: 'Recommandations' }), grid, status, sentinel);
    onLeave(() => observer.disconnect());
    shownSuggestions().then((known) => {
      if (isStale(token)) return;
      add(known);
      observer.observe(sentinel);
    }, () => observer.observe(sentinel));
  }

  function cards(view, title, items) {
    if (items.length === 0) return;
    if (title) view.append(el('h2', { class: 'section-title', text: title }));
    view.append(el('div', { class: 'cards' }, items.map(card)));
  }

  const albumCard = (album) => ({
    name: album.name,
    sub: [artistNames(album.artists), album.release_date?.slice(0, 4)].filter(Boolean).join(' · '),
    images: album.images,
    route: { name: 'album', id: album.id },
    attachMenu: (node) => menus.album(node, album),
  });
  const artistCard = (artist) => ({ name: artist.name, sub: 'Artiste', images: artist.images, round: true, route: { name: 'artist', id: artist.id }, attachMenu: (node) => menus.artist(node, artist) });
  const playlistCard = (playlist) => ({
    name: playlist.name,
    sub: playlist.owner?.display_name ?? 'Playlist',
    images: playlist.images,
    route: { name: 'playlist', id: playlist.id },
    art: { id: playlist.id, name: playlist.name },
    attachMenu: (node) => menus.playlist(node, playlist),
  });

  function notice(text) {
    return el('div', { class: 'notice' }, [icon('alert', 18), el('span', { text })]);
  }

  function pinnedCard(pin, index, onRemove) {
    const button = card({ name: pin.name, sub: PINNED_SUB, images: null, art: pin, route: { name: 'playlist', id: pin.id }, attachMenu: (node) => menus.playlist(node, pin) }, index);
    const name = button.querySelector('.card-name');
    name.dataset.playlistName = pin.id;
    const remove = el('button', { class: 'card-remove', attrs: { title: PIN_REMOVE_LABEL, 'aria-label': PIN_REMOVE_LABEL }, on: { click: onRemove } }, [icon('close', 14)]);
    loadPinnedDetails(pin.id).then((details) => {
      if (!details) return;
      if (typeof details.name === 'string' && details.name) {
        renamePinned(pin.id, details.name);
        name.textContent = details.name;
      }
      if (pickImage(details.images, COVER_CARD)) button.querySelector('.cover').replaceWith(playlistCover({ ...pin, images: details.images }, COVER_CARD));
    }, (error) => log(`épingle : détails indisponibles (${describe(error)})`));
    return el('div', { class: 'card-slot' }, [button, remove]);
  }

  // Playlists maison : ouvertes si elles existent déjà, sinon un clic les crée et les remplit.
  async function spotirustMixes(view, playlists) {
    const entries = await Promise.all(Object.keys(MIXES).map(async (kind) => ({ kind, entry: await mixOf(kind).catch(() => null) })));
    const items = entries.map(({ kind, entry }) => {
      const playlist = entry?.id ? (playlists ?? []).find((known) => known?.id === entry.id) : null;
      if (playlist) return { ...playlistCard(playlist), sub: 'Playlist SpotiRust' };
      return {
        name: MIXES[kind].name(),
        sub: entry?.id ? 'Playlist SpotiRust' : 'Créer la playlist',
        images: [],
        art: { id: `mix-${kind}`, name: MIXES[kind].name() },
        ...(entry?.id ? { route: { name: 'playlist', id: entry.id } } : { onOpen: () => menus.buildMix(kind) }),
      };
    });
    items.push({ name: 'Rewind Machine', sub: 'Remonter le temps', images: [], art: { id: 'rewind', name: 'Rewind Machine' }, route: { name: 'rewind' } });
    cards(view, 'Fait par SpotiRust', items);
  }

  function forYou(view, playlists, userName) {
    const owned = (playlists ?? []).filter((playlist) => playlist.owner?.id === SPOTIFY_OWNER_ID);
    const shown = new Set(owned.map((playlist) => playlist.id));
    const pins = readPinned().filter((pin) => !shown.has(pin.id));
    log(playlists
      ? `pour toi : ${owned.length} playlists Spotify sur ${playlists.length}, ${pins.length} épinglées`
      : `pour toi : bibliothèque indisponible, ${pins.length} épinglées`);

    const grid = el('div', { class: 'cards' }, owned.map(playlistCard).map(card));
    const hint = notice(FOR_YOU_HINT);
    const message = el('p', { class: 'pin-message', attrs: { role: 'status' } });
    const input = el('input', { attrs: { type: 'text', placeholder: PIN_LABEL, 'aria-label': PIN_LABEL, spellcheck: 'false', autocomplete: 'off' } });

    function syncEmpty() {
      const empty = grid.children.length === 0;
      grid.hidden = empty;
      hint.hidden = !empty;
    }

    function say(text, isError = false) {
      message.textContent = text;
      message.classList.toggle('is-error', isError);
      message.classList.remove('is-fresh');
      void message.offsetWidth;
      message.classList.add('is-fresh');
    }

    function addPinned(pin) {
      const slot = pinnedCard(pin, grid.children.length, () => {
        if (slot.classList.contains('is-leaving')) return;
        unpinPlaylist(pin.id);
        shown.delete(pin.id);
        slot.classList.add('is-leaving');
        setTimeout(() => {
          slot.remove();
          syncEmpty();
        }, CARD_LEAVE_MS);
      });
      shown.add(pin.id);
      grid.append(slot);
      syncEmpty();
    }

    function submit(event) {
      event.preventDefault();
      const id = parsePlaylistLink(input.value);
      if (!id) {
        say(PIN_INVALID, true);
        return;
      }
      if (shown.has(id)) {
        say(PIN_DUPLICATE, true);
        return;
      }
      try {
        addPinned(pinPlaylist(id));
      } catch (error) {
        say(error.message, true);
        return;
      }
      input.value = '';
      say(PIN_ADDED);
    }

    pins.forEach(addPinned);
    syncEmpty();
    discoverSpotifyPlaylists((playlists ?? []).map((playlist) => playlist.id)).then((added) => {
      if (added === 0 || !grid.isConnected) return;
      readPinned().filter((pin) => !shown.has(pin.id)).forEach(addPinned);
    });
    view.append(
      userName ? homeHead('Conçu pour', userName) : el('h2', { class: 'section-title', text: 'Pour toi' }),
      grid,
      hint,
      el('form', { class: 'pin-form', attrs: { novalidate: true }, on: { submit } }, [
        el('div', { class: 'search' }, [icon('link', 16), input]),
        el('button', { class: 'pin-add', attrs: { type: 'submit' } }, [icon('plus', 15), el('span', { text: 'Ajouter' })]),
      ]),
      message,
    );
  }

  const pickArt = (pick, size) => (pick.kind === 'playlist' ? playlistCover(pick, size) : cover(pick.images, size));

  function quickCard(pick, index) {
    const open = el('button', { class: 'quick-open', on: { click: () => navigate({ name: pick.kind, id: pick.id }) } }, [pickArt(pick, QUICK_COVER), el('span', { class: 'quick-name', text: pick.name })]);
    const play = el('button', {
      class: 'quick-play',
      attrs: { title: 'Lire', 'aria-label': 'Lire' },
      on: { click: () => player.play({ contextUri: pick.uri }).catch(report) },
    }, [icon('play', 16)]);
    const node = el('div', { class: 'quick-card' }, [open, play]);
    node.style.setProperty('--i', index);
    menus[pick.kind](node, pick.entity);
    return node;
  }

  function likedCard() {
    const open = el('button', { class: 'quick-open', on: { click: () => navigate({ name: 'liked' }) } }, [playlistCover({ id: LIKED_ID, name: LIKED_NAME }, QUICK_COVER), el('span', { class: 'quick-name', text: LIKED_NAME })]);
    const play = el('button', {
      class: 'quick-play',
      attrs: { title: 'Lire', 'aria-label': 'Lire' },
      on: { click: () => playLiked(player.shuffleFor(LIKED_SOURCE.uri)).catch(report) },
    }, [icon('play', 16)]);
    return el('div', { class: 'quick-card' }, [open, play]);
  }

  // Le jour où Spotify renouvelle une de ses playlists de la semaine, elle passe en grand en haut de l'accueil.
  function weeklyHero(playlists) {
    const today = WEEKLY_DROPS.find((drop) => drop.day === new Date().getDay());
    if (!today) return null;
    const known = [
      ...(playlists ?? []).filter((playlist) => playlist?.id && playlist?.name).map((playlist) => ({ id: playlist.id, name: playlist.name, images: playlist.images ?? null })),
      ...readPinned().map((pin) => ({ id: pin.id, name: pin.name, images: null })),
    ];
    const found = known.find((playlist) => today.match.test(playlist.name));
    const dismissKey = `${found?.id}:${new Date().toDateString()}`;
    if (found && localStorage.getItem(WEEKLY_HIDDEN_KEY) === dismissKey) return null;
    if (!found) {
      log(`accueil : playlist du jour introuvable (${known.length} connues)`);
      return null;
    }
    const art = el('div', { class: 'weekly-art' }, [playlistCover(found, WEEKLY_COVER)]);
    if (!found.images) {
      loadPinnedDetails(found.id).then((details) => {
        if (art.isConnected && pickImage(details?.images, WEEKLY_COVER)) art.replaceChildren(playlistCover({ ...found, images: details.images }, WEEKLY_COVER));
      }, (error) => log(`accueil : pochette de ${found.name} indisponible (${describe(error)})`));
    }
    const play = el('button', { class: 'weekly-play', attrs: { type: 'button' }, on: { click: () => player.play({ contextUri: `spotify:playlist:${found.id}` }).catch(report) } }, [icon('play', 18), el('span', { text: 'Écouter' })]);
    const open = el('button', { class: 'weekly-open', attrs: { type: 'button' }, on: { click: () => navigate({ name: 'playlist', id: found.id }) } }, [el('span', { text: 'Voir les titres' })]);
    const hide = el('button', { class: 'weekly-hide', attrs: { type: 'button', title: 'Masquer', 'aria-label': 'Masquer' } }, [icon('close', 14)]);
    const node = el('section', { class: 'weekly' }, [
      hide,
      art,
      el('div', { class: 'weekly-text' }, [
        el('span', { class: 'weekly-kicker', text: today.kicker }),
        el('h2', { class: 'weekly-title', text: found.name }),
        el('p', { class: 'weekly-hint', text: today.hint }),
        el('div', { class: 'weekly-actions' }, [play, open]),
      ]),
    ]);
    hide.addEventListener('click', () => {
      localStorage.setItem(WEEKLY_HIDDEN_KEY, dismissKey);
      node.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-8px) scale(0.98)' }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }).finished.then(() => node.remove(), () => node.remove());
    });
    menus.playlist(node, found);
    return node;
  }

  const homeHead = (kicker, title) => el('div', { class: 'home-head' }, [el('span', { class: 'home-kicker', text: kicker }), el('h2', { class: 'home-title', text: title })]);

  // Les raccourcis : les titres likés, puis les dernières playlists et albums écoutés.
  function quickPicks(view, history, playlists) {
    const picks = recentContexts(history, playlists);
    view.append(el('div', { class: 'quick-grid' }, [likedCard(), ...picks.map((pick, index) => quickCard(pick, index + 1))]));
  }

  function recentGrid(view, history) {
    const seen = new Set();
    const tracks = history.map((entry) => entry.track).filter((track) => track.uri && !seen.has(track.uri) && seen.add(track.uri)).slice(0, RECENT_COUNT);
    if (tracks.length === 0) return;
    const tiles = tracks.map((track, index) => {
      const playable = track.is_playable !== false && !track.is_local;
      const tile = el('button', { class: 'mini-track', attrs: { 'data-uri': track.uri, disabled: !playable }, on: { click: () => playQueue(track, index, tracks).catch(report) } }, [
        cover(track.album?.images, RECENT_COVER),
        el('span', { class: 'mini-text' }, [
          el('div', { class: 'mini-name', text: track.name }),
          el('div', { class: 'mini-artist' }, artistLinks(track.artists, toArtist)),
        ]),
        el('span', { class: 'mini-play' }, [icon('play', 14)]),
      ]);
      tile.style.setProperty('--i', index);
      menus.track(tile, track);
      return tile;
    });
    view.append(homeHead('Tes dernières écoutes', 'Écoutés récemment'), el('div', { class: 'mini-grid' }, tiles));
  }

  function shuffleTops(view, tracks) {
    const uris = tracks.filter((track) => track.uri && track.is_playable !== false && !track.is_local).map((track) => track.uri);
    if (uris.length === 0) return;
    const seen = new Set();
    const albums = tracks
      .map((track) => track.album)
      .filter((album) => album?.id && pickImage(album.images, COVER_MOSAIC) && !seen.has(album.id) && seen.add(album.id))
      .slice(0, MOSAIC_TILES);
    const tiles = albums.length === MOSAIC_TILES ? albums : albums.slice(0, 1);
    const single = tiles.length === 1;
    const button = el('button', {
      class: 'shuffle-card',
      on: {
        click: () => {
          button.disabled = true;
          player.play({ uris: shuffled(uris).slice(0, QUEUE_WINDOW) }).catch(report).finally(() => {
            button.disabled = false;
          });
        },
      },
    }, [
      el('div', { class: single ? 'mosaic is-single' : 'mosaic' }, tiles.map((album) => cover(album.images, single ? COVER_MOSAIC * 2 : COVER_MOSAIC))),
      el('div', { class: 'shuffle-text' }, [
        el('div', { class: 'shuffle-name', text: 'Lancer la lecture' }),
        el('div', { class: 'shuffle-sub', text: `${uris.length} titres parmi tes plus écoutés, dans le désordre` }),
      ]),
      el('span', { class: 'shuffle-play' }, [icon('play', 16)]),
    ]);
    view.append(el('h2', { class: 'section-title', text: 'Tes tops en aléatoire' }), button);
  }

  // Quand Spotify refuse la liste d'une playlist, la file d'attente du lecteur reste lisible tant qu'elle joue.
  function upNext(view, token, contextUri) {
    const section = el('section');
    view.append(section);
    let shownKey = null;
    let timer = null;
    let sequence = 0;
    let entered = false;

    async function refresh() {
      const request = ++sequence;
      try {
        const queue = await get('/v1/me/player/queue');
        if (isStale(token) || request !== sequence) return;
        const tracks = [queue?.currently_playing, ...(queue?.queue ?? [])].filter((item) => item?.type === 'track');
        log(`à suivre : ${tracks.length} titres`);
        if (tracks.length === 0) {
          clear(section);
          return;
        }
        section.replaceChildren(
          el('h2', { class: 'section-title', text: 'À suivre' }),
          el('div', { class: 'tracks' }, tracks.map((track, index) => trackRow(track, {
            index,
            number: index + 1,
            showCover: true,
            showAlbum: true,
            onPlay: () => player.play({ contextUri, offsetUri: track.uri }).catch(report),
          }))),
        );
        syncSaved(tracks);
        markCurrent();
      } catch (error) {
        log(`à suivre en erreur : ${describe(error)}`);
        if (request === sequence) clear(section);
      }
    }

    watchPlayer((state) => {
      const key = state.context?.uri === contextUri ? state.track?.uri ?? null : null;
      if (key === shownKey) return;
      shownKey = key;
      clearTimeout(timer);
      if (key === null) {
        sequence++;
        clear(section);
        return;
      }
      // L'API Web suit le lecteur avec un léger retard : interrogée trop tôt, elle renvoie encore l'ancienne file.
      timer = setTimeout(refresh, entered ? QUEUE_REFRESH_DELAY_MS : 0);
    });
    entered = true;
    onLeave(() => clearTimeout(timer));
  }

  // Section chargée seulement quand la fin de la liste approche, une fois toute la playlist affichée : les graines sont ses titres.
  function recommended(view, token, playlist, list) {
    const editable = isEditablePlaylist(playlist);
    const rows = el('div', { class: 'tracks reco-list' });
    const refresh = el('button', { class: 'reco-refresh', attrs: { type: 'button' } }, [icon('refresh', 16), el('span', { text: 'Actualiser' })]);
    const section = el('section', { class: 'reco' }, [
      el('h2', { class: 'section-title', text: 'Recommandés' }),
      el('p', { class: 'reco-sub', text: 'Basés sur le contenu de cette playlist' }),
      rows,
      refresh,
    ]);
    const anchor = el('div', { class: 'sentinel' });
    let current = [];

    const number = () => rows.querySelectorAll('.number').forEach((cell, index) => {
      cell.textContent = String(index + 1);
    });

    async function draw(count) {
      try {
        return await recommend(playlist.id, list.all(), count);
      } catch (error) {
        log(`recommandations indisponibles (${error.status ?? error.name})`);
        return [];
      }
    }

    async function add(track, row, button) {
      button.disabled = true;
      if (!(await menus.addToPlaylist(playlist, track.uri))) {
        button.disabled = false;
        return;
      }
      if (isStale(token)) return;
      list.append(track);
      current = current.filter((candidate) => candidate !== track);
      row.classList.add('is-leaving');
      const [replacement] = await Promise.all([draw(1), new Promise((resolve) => setTimeout(resolve, CARD_LEAVE_MS))]).then(([batch]) => batch);
      if (isStale(token)) return;
      row.remove();
      if (replacement) {
        current.push(replacement);
        rows.append(rowFor(replacement, current.length - 1));
      }
      if (current.length === 0) section.remove();
      number();
      markCurrent();
    }

    function rowFor(track, index) {
      const button = editable ? el('button', { class: 'reco-add', text: 'Ajouter', attrs: { type: 'button' } }) : null;
      const row = trackRow(track, {
        index,
        number: index + 1,
        showCover: true,
        showAlbum: true,
        action: button,
        onPlay: () => playQueue(track, current.indexOf(track), current).catch(report),
      });
      button?.addEventListener('click', (event) => {
        event.stopPropagation();
        add(track, row, button).catch(report);
      });
      return row;
    }

    async function fill() {
      refresh.disabled = true;
      section.classList.add('is-busy');
      const batch = await draw(RECO_COUNT);
      if (isStale(token)) return;
      refresh.disabled = false;
      section.classList.remove('is-busy');
      if (batch.length === 0) {
        if (current.length === 0) section.remove();
        else toast(RECO_EXHAUSTED);
        return;
      }
      current = batch;
      rows.replaceChildren(...batch.map(rowFor));
      if (!editable) syncSaved(batch);
      markCurrent();
    }

    refresh.addEventListener('click', () => fill().catch(report));
    view.append(anchor);
    const watcher = new IntersectionObserver(async (changes) => {
      if (!changes.some((change) => change.isIntersecting)) return;
      watcher.disconnect();
      await list.complete;
      if (isStale(token)) return;
      rows.append(...Array.from({ length: RECO_SKELETON_ROWS }, () => el('div', { class: 'reco-skeleton' })));
      anchor.replaceWith(section);
      fill().catch(report);
    }, { root: main, rootMargin: RECO_MARGIN });
    watcher.observe(anchor);
    onLeave(() => watcher.disconnect());
  }

  // Playlist que l'API refuse de lister : ses premiers titres viennent de la file du lecteur, par une lecture éclair gardée en mémoire.
  function restricted(view, token, id, contextUri) {
    const section = el('section', { class: 'peek' });
    view.append(section);
    let loading = false;
    let query = '';
    let rows = [];

    // Spotify ne livre que les premiers titres de ces playlists : le filtre porte sur ce qui est affiché.
    function applyQuery() {
      for (const { track, row } of rows) row.hidden = Boolean(query) && !normalize(`${track.name} ${artistNames(track.artists)} ${track.album?.name ?? ''}`).includes(query);
    }

    function show(tracks) {
      const refresh = el('button', { class: 'reco-refresh', attrs: { type: 'button' }, on: { click: () => load().catch(report) } }, [icon('refresh', 16), el('span', { text: 'Actualiser' })]);
      rows = tracks.map((track, index) => ({
        track,
        row: trackRow(track, {
          index,
          number: index + 1,
          showCover: true,
          showAlbum: true,
          onPlay: () => player.play({ contextUri, offsetUri: track.uri }).catch(report),
        }),
      }));
      section.replaceChildren(
        el('div', { class: 'peek-bar' }, [el('span', { class: 'peek-count', text: `${tracks.length} premiers titres` }), refresh]),
        el('div', { class: 'tracks' }, rows.map((entry) => entry.row)),
      );
      applyQuery();
      syncSaved(tracks);
      markCurrent();
    }

    function fail(error) {
      log(`lecture éclair en échec : ${error.code ?? describe(error)}`);
      if (error.code === 'remote') {
        section.replaceChildren(notice(PLAYLIST_RESTRICTION));
        upNext(view, token, contextUri);
        return;
      }
      section.replaceChildren(
        notice(PEEK_FAILED),
        el('button', { class: 'reco-refresh', attrs: { type: 'button' }, on: { click: () => load().catch(report) } }, [icon('refresh', 16), el('span', { text: 'Réessayer' })]),
      );
    }

    async function peekWhenFree() {
      for (let attempt = 0; ; attempt++) {
        try {
          return await player.peekContext(contextUri);
        } catch (error) {
          if (error.code !== 'busy' || attempt === PEEK_BUSY_RETRIES || isStale(token)) throw error;
          await new Promise((resolve) => setTimeout(resolve, PEEK_BUSY_RETRY_MS));
        }
      }
    }

    async function load() {
      if (loading) return;
      loading = true;
      section.replaceChildren(...Array.from({ length: PEEK_SKELETON_ROWS }, () => el('div', { class: 'reco-skeleton' })));
      try {
        const found = await peekWhenFree();
        // Gardé même si la vue a été quittée entre-temps : la lecture éclair a eu lieu, autant ne pas la refaire.
        const tracks = writePeek(id, found.tracks);
        if (found.name) learnName(id, found.name);
        if (isStale(token)) return;
        if (tracks) show(tracks);
        else fail(new Error('file vide'));
      } catch (error) {
        if (!isStale(token)) fail(error);
      } finally {
        loading = false;
      }
    }

    const handle = {
      setQuery(text) {
        query = normalize(text.trim());
        applyQuery();
      },
    };
    const cached = readPeek(id);
    if (cached) {
      show(cached);
      return handle;
    }
    section.replaceChildren(...Array.from({ length: PEEK_SKELETON_ROWS }, () => el('div', { class: 'reco-skeleton' })));
    let asked = false;
    watchPlayer((state) => {
      if (!state.ready || asked) return;
      asked = true;
      load().catch(report);
    });
    return handle;
  }

  const VIEWS = {
    // Onglet ajouté par un plugin : il remplit la vue, et peut rendre une fonction appelée quand on la quitte.
    async plugin(view, route) {
      const tab = pluginTab(route.id);
      if (!tab) {
        view.append(notice('Cet onglet n’existe plus : son plugin a été coupé ou modifié.'));
        return;
      }
      view.classList.add('plugin-view');
      view.dataset.plugin = tab.plugin;
      try {
        const cleanup = await tab.render?.(view);
        if (typeof cleanup === 'function') onLeave(cleanup);
      } catch (error) {
        log(`[plugin ${tab.plugin}] onglet en erreur : ${describe(error)}`);
        view.append(notice(`Le plugin ${tab.plugin} a échoué : ${error?.message ?? error}`));
      }
    },

    async settings(view, route) {
      onLeave(renderSettings(view, { onLogout, tab: route.tab ?? null, page: route.page ?? 0, profile: settle('profil', loadProfile()) }));
    },

    async home(view, route, token) {
      view.append(homeBackdrop());
      const jackpot = el('button', { class: 'bar-button home-jackpot', attrs: { type: 'button', title: 'Jackpot musical', 'aria-label': 'Jackpot musical' }, on: { click: () => openJackpot().catch((error) => report(error)) } }, [icon('dice', 20)]);
      head(view, { title: greeting(), meta: new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date()), aside: jackpot });
      const greetingTitle = view.querySelector('h1');
      loadProfile().then((user) => {
        const name = typeof user?.display_name === 'string' ? user.display_name.trim() : '';
        if (name && greetingTitle?.isConnected) greetingTitle.textContent = `${greeting()}, ${name}`;
      }, (error) => log(`pseudo indisponible pour l'accueil : ${error.status ?? error.name}`));
      const pending = {
        playlists: settle('pour toi', loadPlaylists()),
        history: settle('historique', recentHistory({ heardOnly: true })),
        artists: settle('artistes du moment', loadTopArtists()),
        tops: settle('tops en aléatoire', loadTopTracks()),
        profile: settle('profil', loadProfile()),
      };
      const [playlists, history] = await Promise.all([pending.playlists, pending.history]);
      if (isStale(token)) return;
      const weekly = weeklyHero(playlists);
      if (weekly) view.append(weekly);
      quickPicks(view, history ?? [], playlists ?? []);
      recentGrid(view, history ?? []);
      const tops = await pending.tops;
      if (isStale(token)) return;
      const profile = await pending.profile;
      if (isStale(token)) return;
      await spotirustMixes(view, playlists);
      if (isStale(token)) return;
      forYou(view, playlists, profile?.display_name ?? null);
      shuffleTops(view, tops ?? []);
      const artists = await pending.artists;
      if (isStale(token)) return;
      cards(view, 'Tes artistes du moment', (artists ?? []).map(artistCard));
      suggestionsSection(view, token);
    },

    async profile(view, route, token) {
      const user = await loadProfile();
      if (isStale(token)) return;
      const pending = { playlists: settle('profil, playlists', loadPlaylists()), artists: settle('profil, artistes', loadTopArtists()) };
      const followers = Number.isFinite(user.followers?.total) ? `${user.followers.total.toLocaleString('fr-FR')} abonnés` : null;
      head(view, { kind: 'Profil', title: user.display_name || user.id, meta: followers, images: user.images ?? [], round: true });
      const [playlists, artists] = await Promise.all([pending.playlists, pending.artists]);
      if (isStale(token)) return;
      const own = (playlists ?? []).filter((playlist) => playlist?.owner?.id === user.id && playlist.public !== false);
      cards(view, 'Tes artistes du moment', (artists ?? []).map(artistCard));
      cards(view, 'Playlists publiques', own.map(playlistCard));
      if (own.length === 0 && !artists?.length) view.append(el('p', { class: 'empty', text: 'Rien à afficher sur ton profil pour l’instant.' }));
    },

    async set(view, route, token) {
      const { renderSet } = await import('./dj-set.js');
      if (isStale(token)) return;
      renderSet(view, { head, navigate, menus, toast, isStale, token, onLeave });
    },

    async stats(view, route, token) {
      const { renderStats } = await import('./retro.js');
      if (isStale(token)) return;
      renderStats(view, { head, navigate, isStale, token, onLeave });
    },

    async retro(view, route, token) {
      const { renderRetro } = await import('./retro.js');
      if (isStale(token)) return;
      await renderRetro(view, { head, isStale, token, navigate, report, onLeave });
    },

    async recent(view, route, token) {
      const history = await recentHistory();
      if (isStale(token)) return;
      const seen = new Set();
      const tracks = history.map((entry) => entry.track).filter((track) => track.uri && !seen.has(track.uri) && seen.add(track.uri));
      head(view, { kind: 'Historique', title: 'Contenu récent', meta: `${tracks.length} titres écoutés récemment` });
      if (tracks.length === 0) {
        view.append(el('p', { class: 'empty', text: 'Aucune écoute récente.' }));
        return;
      }
      const list = trackList(view, token, {
        load: async () => ({ tracks, size: tracks.length, hasMore: false }),
        playTrack: playQueue,
      });
      await list.ready;
    },

    async liked(view, route, token) {
      const first = await getFast('/v1/me/tracks', { limit: PAGE_SIZE, offset: 0 });
      if (isStale(token)) return;
      const addedDates = new WeakMap();
      const toPage = (page) => {
        for (const entry of page.items) addedDates.set(entry.track, entry.added_at);
        return { tracks: page.items.map((entry) => entry.track), size: page.items.length, hasMore: Boolean(page.next) };
      };
      head(view, {
        kind: 'Bibliothèque',
        title: 'Titres likés',
        meta: `${first.total} titres`,
        images: [],
        art: { id: LIKED_ID, name: 'Titres likés' },
        backdrop: first.items.find((entry) => entry.track?.album?.images?.length)?.track.album.images,
        bar: first.total > 0 ? actionBar({
          source: LIKED_SOURCE.uri,
          mix: true,
          tools: [
            filterTool((text) => tracks?.setQuery(text)),
            sortTool(readSort(LIKED_ID), (sort) => {
              writeSort(LIKED_ID, sort);
              tracks?.setSort(sort);
            }),
          ],
          onPlay: async () => {
            const shuffle = player.shuffleFor(LIKED_SOURCE.uri);
            // Toute la liste, dans l'ordre affiché : la première page vient de Spotify et passe devant l'index local,
            // qui date du démarrage et ignore les derniers likes. Un style choisi ne joue que ses titres.
            const pool = styles.picked() ? tracks.shown() : await tracks.whole();
            if (!pool.length) return playLiked(shuffle);
            return player.play({ uris: queueFrom(shuffle ? shuffled(pool) : pool, 0), source: LIKED_SOURCE });
          },
        }) : null,
      });
      const library = likedLibrary();
      showRuntime(view, token, library.then((all) => (all?.length ? sumDurations(all) : 0)));
      let whole = null;
      // Les styles portent sur toute la bibliothèque dès que l'index a répondu, pas sur les seules pages affichées.
      const everything = (loaded) => {
        if (!whole) return loaded;
        const listed = new Set(whole.map((track) => track.uri));
        return [...loaded.filter((track) => !listed.has(track.uri)), ...whole];
      };
      library.then((all) => {
        if (!all?.length || isStale(token)) return;
        whole = all;
        styles.feed(everything(tracks.all()));
      });
      const styles = styleBar(token, {
        onPick: (id) => tracks.setFilter(id ? (track) => stylesOf(track).has(id) : null),
        onNew: () => tracks.refilter(),
      });
      if (first.total > 0) view.append(...styles.nodes);
      const tracks = trackList(view, token, {
        allSaved: true,
        onGrow: (all) => styles.feed(everything(all)),
        loadEverything: () => library,
        sort: readSort(LIKED_ID),
        addedAt: (track) => addedDates.get(track) ?? track.added_at ?? null,
        load: async (offset) => toPage(await get('/v1/me/tracks', { limit: PAGE_SIZE, offset })),
        loadCached: async (offset) => {
          const page = offset === 0 ? first : await peek('/v1/me/tracks', { limit: PAGE_SIZE, offset });
          return page ? toPage(page) : null;
        },
        playTrack: async (track, position, list) => {
          if (!player.shuffleFor(LIKED_SOURCE.uri)) return player.play({ uris: queueFrom(list, position), source: LIKED_SOURCE });
          const urisOf = (entries) => entries.map((entry) => entry.uri);
          const uris = styles.picked() ? urisOf(tracks.shown()) : await wholeOrShown(tracks.whole().then(urisOf), urisOf(list));
          return player.play({ uris: shuffledAfter(track.uri, uris.length ? uris : urisOf(list)), source: LIKED_SOURCE });
        },
      });
      await tracks.ready;
    },

    async playlists(view, route, token) {
      const playlists = await loadPlaylists();
      if (isStale(token)) return;
      // Dernières écoutées d'abord ; les jamais écoutées gardent l'ordre de Spotify (ajout le plus récent en tête).
      const recent = readRecent();
      const lastPlayed = (playlist) => recent[`playlist:${playlist.id}`] ?? 0;
      const ordered = playlists.filter(Boolean).map((playlist, index) => ({ playlist, index })).sort((first, second) => lastPlayed(second.playlist) - lastPlayed(first.playlist) || first.index - second.index);
      searchableCards(view, 'Rechercher une playlist', ordered.map(({ playlist }) => ({ item: playlistCard(playlist), text: `${playlist.name} ${playlist.owner?.display_name ?? ''}` })), 'Aucune playlist.', { kind: 'Bibliothèque', title: 'Playlists', meta: `${playlists.length} playlists` });
    },

    // Playlists archivées : cachées de la barre latérale, toujours dans la bibliothèque Spotify.
    async archives(view, route, token) {
      const archived = readArchives();
      const playlists = archived.length ? await loadPlaylists() : [];
      if (isStale(token)) return;
      const byId = new Map(playlists.filter(Boolean).map((playlist) => [playlist.id, playlist]));
      const entries = archived.map(({ id, name }) => byId.get(id) ?? { id, name, images: [] });
      searchableCards(view, 'Rechercher une archive', entries.map((playlist) => ({ item: playlistCard(playlist), text: playlist.name })), 'Aucune playlist archivée. Clic droit sur une playlist, puis Archiver, pour la ranger ici.', { kind: 'Bibliothèque', title: 'Archives', meta: `${archived.length} playlist${archived.length > 1 ? 's' : ''} archivée${archived.length > 1 ? 's' : ''}` });
    },

    async albums(view, route, token) {
      // Tous les albums sont lus, pour que la recherche ne rate pas ceux au-delà de la première page.
      const albums = [];
      let total = 0;
      for (let page = 0; page < ALBUM_PAGES; page++) {
        const body = await getFast('/v1/me/albums', { limit: PAGE_SIZE, offset: page * PAGE_SIZE });
        if (isStale(token)) return;
        total = body?.total ?? 0;
        albums.push(...(body?.items ?? []).map((entry) => entry.album).filter(Boolean));
        if (albums.length >= total || !body?.next) break;
      }
      searchableCards(view, 'Rechercher un album', albums.map((album) => ({ item: albumCard(album), text: `${album.name} ${artistNames(album.artists)}` })), 'Aucun album enregistré.', { kind: 'Bibliothèque', title: 'Albums', meta: `${total} albums enregistrés` });
    },

    async artists(view, route, token) {
      const followed = [];
      let after = null;
      // La liste des artistes suivis se parcourt par curseur, pas par décalage.
      for (let page = 0; page < FOLLOWED_PAGES; page++) {
        const body = await get('/v1/me/following', { type: 'artist', limit: PAGE_SIZE, ...(after ? { after } : {}) });
        if (isStale(token)) return;
        followed.push(...(body?.artists?.items ?? []).filter(Boolean));
        after = body?.artists?.cursors?.after ?? null;
        if (!after || !body?.artists?.next) break;
      }
      followed.sort((first, second) => first.name.localeCompare(second.name, 'fr'));
      head(view, { kind: 'Bibliothèque', title: 'Artistes suivis', meta: `${followed.length} artistes` });
      if (followed.length === 0) view.append(el('p', { class: 'empty', text: 'Tu ne suis aucun artiste. Ouvre un artiste puis appuie sur Suivre.' }));
      cards(view, null, followed.map(artistCard));
    },

    async episodes(view, route, token) {
      const { renderEpisodes } = await import('./podcasts.js');
      if (isStale(token)) return;
      await renderEpisodes(view, { head, cards, isStale, token, report });
    },

    // Ancienne page Podcasts : ses émissions sont maintenant en tête de « Vos épisodes ».
    async shows(view, route, token) {
      const { renderEpisodes } = await import('./podcasts.js');
      if (isStale(token)) return;
      await renderEpisodes(view, { head, cards, isStale, token, report });
    },

    async show(view, route, token) {
      const { renderShow } = await import('./podcasts.js');
      if (isStale(token)) return;
      await renderShow(view, route, { head, actionBar, isStale, token, report });
    },

    async playlist(view, route, token) {
      // La copie gardée s'affiche tout de suite ; si Spotify renvoie un autre nom ou une autre pochette, la page est refaite.
      let shown = null;
      let early = null;
      const onFresh = (fresh) => {
        if (!shown) {
          early = fresh;
          return;
        }
        const changed = fresh?.name !== shown.name || JSON.stringify(fresh?.images ?? []) !== JSON.stringify(shown.images ?? []);
        if (isStale(token) || !changed) return;
        patchPlaylist(route.id, { name: fresh.name, images: fresh.images });
        navigate(currentRoute);
      };
      const [{ playlist, listable }] = await Promise.all([resolvePlaylist(route.id, onFresh), settle('bibliothèque', loadPlaylists())]);
      shown = playlist;
      if (early) onFresh(early);
      if (isStale(token)) return;
      const total = playlist.items?.total ?? playlist.tracks?.total;
      const entity = { kind: 'playlist', value: { ...playlist, id: route.id } };
      const addedDates = new WeakMap();
      let tracks = null;
      const tools = listable ? [
        filterTool((text) => tracks?.setQuery(text)),
        sortTool(readSort(route.id), (sort) => {
          writeSort(route.id, sort);
          tracks?.setSort(sort);
        }),
      ] : [filterTool((text) => peeked?.setQuery(text))];
      let peeked = null;
      head(view, {
        kind: 'Playlist',
        title: playlist.name,
        meta: [playlist.owner?.display_name, isOwnPlaylist(playlist) ? visibilityOf(playlist) : null, Number.isFinite(total) ? `${total} titres` : null].filter(Boolean).join(' · '),
        images: playlist.images,
        art: { id: route.id, name: playlist.name },
        nameKey: listable ? null : route.id,
        onTitle: isOwnPlaylist(playlist) ? () => menus.editPlaylist(entity.value) : null,
        bar: actionBar({
          entity,
          library: true,
          mix: true,
          tools,
          contextUri: playlist.uri,
          onPlay: () => (player.shuffleFor(playlist.uri) ? shufflePlay(playlist.uri, total, tracks?.all().map((track) => track.uri)) : player.play({ contextUri: playlist.uri })),
        }),
      });
      if (listable) showRuntime(view, token, playlistRuntime(route.id, playlist.snapshot_id, total));
      if (buildOf(route.id)) view.append(buildPanel(route.id, () => !isStale(token) && navigate(currentRoute)));
      if (!listable) {
        peeked = restricted(view, token, route.id, playlist.uri);
        return;
      }
      const editable = isEditablePlaylist(playlist);
      const itemsPath = `/v1/playlists/${route.id}/items`;
      const toPage = (page) => {
        const kept = page.items.filter((entry) => (entry.item ?? entry.track) && (entry.item ?? entry.track).type !== 'episode');
        for (const entry of kept) addedDates.set(entry.item ?? entry.track, entry.added_at);
        return { tracks: kept.map((entry) => entry.item ?? entry.track), size: page.items.length, hasMore: Boolean(page.next) };
      };
      tracks = trackList(view, token, {
        sort: readSort(route.id),
        reorder: editable ? async (from, to) => {
          await snapshotBefore(route.id, playlist.name);
          return put(`/v1/playlists/${route.id}/items`, { body: { range_start: from, insert_before: to > from ? to + 1 : to, range_length: 1 } });
        } : null,
        addedAt: (track) => addedDates.get(track),
        context: editable ? { playlistId: route.id, onRemoved: (uri) => tracks.removeUri(uri) } : null,
        load: async (offset) => toPage(await get(itemsPath, { limit: PAGE_SIZE, offset })),
        loadCached: async (offset) => {
          const page = await peek(itemsPath, { limit: PAGE_SIZE, offset });
          return page ? toPage(page) : null;
        },
        playTrack: (track) => (player.shuffleFor(playlist.uri) ? shuffleFrom(playlist.uri, track.uri, tracks.all().map((entry) => entry.uri)) : player.play({ contextUri: playlist.uri, offsetUri: track.uri })),
      });
      try {
        await tracks.ready;
      } catch (error) {
        if (isStale(token) || !isDenied(error)) throw error;
        for (const tool of tools) tool.remove();
        restricted(view, token, route.id, playlist.uri);
        return;
      }
      if (!isStale(token)) recommended(view, token, entity.value, tracks);
    },

    async rewind(view, route, token) {
      const period = readPeriod();
      const now = new Date();
      const isFuture = ({ year, month }) => year > now.getFullYear() || (year === now.getFullYear() && month > now.getMonth());
      const go = (next) => {
        if (isFuture(next)) return;
        writePeriod(next);
        navigate({ name: 'rewind' }, { remember: false });
      };
      const shift = (delta) => {
        const index = period.year * 12 + period.month + delta;
        go({ year: Math.floor(index / 12), month: index % 12 });
      };
      const loading = rewindTracks(period);
      const pickYear = el('button', { class: 'rewind-period', attrs: { type: 'button', 'aria-haspopup': 'menu' } }, [el('span', { text: periodLabel(period) }), icon('chevron', 13)]);
      pickYear.addEventListener('click', async () => {
        if (isMenuAnchoredTo(pickYear)) return closeMenus();
        const { firstYear } = await loading;
        const years = [];
        for (let year = now.getFullYear(); year >= Math.min(firstYear, period.year); year--) years.push(year);
        openMenu(years.map((year) => ({
          label: String(year),
          checked: year === period.year ? true : undefined,
          children: MONTHS.map((name, month) => ({ label: name, disabled: isFuture({ year, month }), checked: year === period.year && month === period.month ? true : undefined, onSelect: () => go({ year, month }) })),
        })), { label: 'Choisir le mois', anchor: pickYear, below: true });
      });
      const previous = el('button', { class: 'bar-button', attrs: { type: 'button', title: 'Mois précédent', 'aria-label': 'Mois précédent' }, on: { click: () => shift(-1) } }, [icon('chevron', 16)]);
      previous.firstChild.style.transform = 'rotate(180deg)';
      const next = el('button', { class: 'bar-button', attrs: { type: 'button', title: 'Mois suivant', 'aria-label': 'Mois suivant' }, on: { click: () => shift(1) } }, [icon('chevron', 16)]);
      next.disabled = isFuture({ year: period.month === 11 ? period.year + 1 : period.year, month: (period.month + 1) % 12 });
      const picker = el('div', { class: 'rewind-picker' }, [previous, pickYear, next]);
      const { tracks } = await loading;
      if (isStale(token)) return;
      const uris = tracks.map((track) => track.uri);
      head(view, {
        kind: 'Playlist',
        title: 'Rewind Machine',
        meta: `${periodLabel(period)} · ${tracks.length} titres`,
        images: [],
        art: { id: 'rewind', name: 'Rewind Machine' },
        backdrop: tracks.find((track) => track.album?.images?.length)?.album.images,
        bar: actionBar({ mix: true, source: REWIND_SOURCE.uri, tools: [picker], onPlay: () => uris.length && player.play({ uris: queueFrom(player.shuffleFor(REWIND_SOURCE.uri) ? shuffled(tracks) : tracks, 0), source: REWIND_SOURCE }) }),
      });
      if (tracks.length === 0) {
        view.append(notice('Rien de liké ni ajouté à tes playlists ce mois-là. Essaie un autre mois.'));
        return;
      }
      await trackList(view, token, {
        addedAt: (track) => track.added_at ?? null,
        load: async (offset) => (offset === 0 ? { tracks, size: tracks.length, hasMore: false } : { tracks: [], size: 0, hasMore: false }),
        playTrack: (track, position, list) => player.play({ uris: queueFrom(list, position), source: REWIND_SOURCE }),
      }).ready;
    },

    async radio(view, route, token) {
      const radio = currentRadio();
      if (!radio) {
        head(view, { title: RADIO_TITLE });
        view.append(notice(RADIO_EMPTY));
        return;
      }
      const { seed, tracks, contextUri = null } = radio;
      const uris = tracks.map((track) => track.uri);
      head(view, {
        kind: RADIO_TITLE,
        title: `Radio de ${seed.name}`,
        meta: [artistNames(seed.artists), `${tracks.length} titres`].filter(Boolean).join(' · '),
        images: seed.album?.images,
        bar: actionBar({ mix: true, contextUri, onPlay: () => player.play(contextUri ? { contextUri } : { uris }) }),
      });
      await trackList(view, token, {
        load: async (offset) => (offset === 0 ? { tracks, size: tracks.length, hasMore: false } : { tracks: [], size: 0, hasMore: false }),
        playTrack: (track) => player.play(contextUri ? { contextUri, offsetUri: track.uri } : { uris, offsetUri: track.uri }),
      }).ready;
    },

    async album(view, route, token) {
      const album = await get(`/v1/albums/${route.id}`);
      if (isStale(token)) return;
      const artist = album.artists?.[0];
      head(view, {
        kind: album.album_type === 'single' ? 'Single' : 'Album',
        title: album.name,
        meta: [artistNames(album.artists), album.release_date?.slice(0, 4), `${album.total_tracks} titres`].filter(Boolean).join(' · '),
        images: album.images,
        bar: actionBar({
          entity: { kind: 'album', value: album },
          library: true,
          mix: true,
          tools: [filterTool((text) => tracks?.setQuery(text)), artist ? link(`Voir ${artist.name}`, { name: 'artist', id: artist.id }) : null],
          contextUri: album.uri,
          onPlay: () => (player.shuffleFor(album.uri) ? shufflePlay(album.uri, album.total_tracks) : player.play({ contextUri: album.uri })),
        }),
      });
      const tracks = trackList(view, token, {
        showCover: false,
        showAlbum: false,
        load: async (offset) => {
          const page = offset === 0 ? album.tracks : await get(`/v1/albums/${route.id}/tracks`, { limit: PAGE_SIZE, offset });
          return { tracks: page.items, size: page.items.length, hasMore: Boolean(page.next) };
        },
        playTrack: (track) => player.play({ contextUri: album.uri, offsetUri: track.uri }),
      });
      await tracks.ready;
    },

    async artist(view, route, token) {
      const artist = await get(`/v1/artists/${route.id}`);
      if (isStale(token)) return;
      head(view, {
        kind: 'Artiste',
        title: artist.name,
        images: artist.images,
        round: true,
        bar: actionBar({ entity: { kind: 'artist', value: artist }, library: true, contextUri: artist.uri, onPlay: () => player.play({ contextUri: artist.uri }) }),
      });
      let top = [];
      try {
        // La route des titres populaires est fermée à cette app : la recherche les classe à peu près par popularité.
        const page = await get('/v1/search', { q: `artist:"${artist.name.replaceAll('"', '')}"`, type: 'track', limit: SEARCH_LIMIT });
        top = (page?.tracks?.items ?? []).filter((track) => track?.artists?.some((credit) => credit.id === route.id)).slice(0, ARTIST_TOP_COUNT);
      } catch (error) {
        log(`artiste : titres populaires indisponibles (${error.status ?? error.name})`);
      }
      if (isStale(token)) return;
      if (top.length) {
        view.append(el('h2', { class: 'section-title', text: 'Populaires' }));
        await trackList(view, token, {
          load: async () => ({ tracks: top, size: top.length, hasMore: false }),
          playTrack: playQueue,
        }).ready;
        if (isStale(token)) return;
      }
      likedByArtist(view, token, route.id);
      const albums = [];
      for (let index = 0; index < ARTIST_ALBUM_PAGES; index++) {
        const page = await get(`/v1/artists/${route.id}/albums`, { limit: ARTIST_ALBUM_LIMIT, offset: index * ARTIST_ALBUM_LIMIT, include_groups: 'album,single' });
        if (isStale(token)) return;
        albums.push(...(page.items ?? []).filter(Boolean));
        if (!page.next) break;
      }
      if (albums.length === 0) return;
      const isAlbum = (album) => album.album_type === 'album';
      const groups = [
        { label: 'Tout', items: albums },
        { label: 'Albums', items: albums.filter(isAlbum) },
        { label: 'Singles et EP', items: albums.filter((album) => !isAlbum(album)) },
      ].filter((group) => group.items.length);
      const grid = el('div', { class: 'cards' });
      const chips = groups.map((group) => el('button', { class: 'thumb-choice', text: group.label, attrs: { type: 'button', 'aria-pressed': 'false' }, on: { click: () => showGroup(group) } }));
      function showGroup(group) {
        chips.forEach((chip, index) => chip.setAttribute('aria-pressed', String(groups[index] === group)));
        grid.replaceChildren(...group.items.map(albumCard).map(card));
      }
      view.append(el('h2', { class: 'section-title', text: 'Discographie' }), el('div', { class: 'thumb-row artist-filters', attrs: { role: 'group', 'aria-label': 'Filtrer la discographie' } }, chips), grid);
      showGroup(groups[0]);
    },

    async search(view, route, token) {
      head(view, { kind: 'Recherche', title: route.query });
      const filter = SEARCH_FILTERS.find((entry) => entry.key === route.filter) ?? SEARCH_FILTERS[0];
      // Changer d'onglet ne compte pas comme une page : « retour » ramène à ce qu'on regardait avant la recherche.
      const show = (key) => navigate({ name: 'search', query: route.query, ...(key === SEARCH_FILTERS[0].key ? {} : { filter: key }) }, { remember: false });
      view.append(el('div', { class: 'thumb-row search-filters', attrs: { role: 'group', 'aria-label': 'Filtrer les résultats' } }, SEARCH_FILTERS.map((entry) => el('button', {
        class: 'thumb-choice',
        text: entry.label,
        attrs: { type: 'button', 'aria-pressed': String(entry === filter) },
        on: { click: () => entry !== filter && show(entry.key) },
      }))));
      const nothing = () => view.append(el('p', { class: 'empty', text: 'Aucun résultat.' }));
      const find = (type, offset = 0) => get('/v1/search', { q: route.query, type, limit: SEARCH_LIMIT, offset });
      const moreButton = (onClick) => el('button', { class: 'search-more', attrs: { type: 'button' }, on: { click: onClick } }, [el('span', { text: 'Voir plus' }), icon('chevron', 14)]);

      if (filter.key === 'track') {
        const first = await find('track');
        if (isStale(token)) return;
        if (!(first.tracks?.items ?? []).some(Boolean)) {
          nothing();
          return;
        }
        await trackList(view, token, {
          load: async (offset) => {
            const page = offset === 0 ? first : await find('track', offset);
            const items = page.tracks?.items ?? [];
            return { tracks: items.filter(Boolean), size: items.length, hasMore: Boolean(page.tracks?.next) && items.length > 0 && offset + items.length < SEARCH_TRACK_MAX };
          },
          playTrack: playQueue,
        }).ready;
        return;
      }

      if (filter.key !== SEARCH_FILTERS[0].key) {
        const toCard = { artist: artistCard, album: albumCard, playlist: playlistCard, show: showCard }[filter.key];
        const grid = el('div', { class: 'cards' });
        let offset = 0;
        let count = 0;
        let busy = false;
        const more = moreButton(() => fill().catch(report));
        async function fill() {
          if (busy) return;
          busy = true;
          more.disabled = true;
          try {
            const page = (await find(filter.key, offset))[`${filter.key}s`];
            if (isStale(token)) return;
            const items = page?.items ?? [];
            offset += items.length;
            const fresh = items.filter(Boolean).map(toCard);
            grid.append(...fresh.map((entry, index) => card(entry, index)));
            count += fresh.length;
            more.hidden = !page?.next || items.length === 0;
          } finally {
            busy = false;
            more.disabled = false;
          }
        }
        await fill();
        if (isStale(token)) return;
        if (count === 0) nothing();
        else view.append(grid, more);
        return;
      }

      const results = await find(SEARCH_TYPES);
      if (isStale(token)) return;
      const tracks = (results.tracks?.items ?? []).filter(Boolean);
      // Artistes avant les titres : sous dix titres et les albums, personne ne les voyait.
      const artists = (results.artists?.items ?? []).filter(Boolean).map((artist) => ({ ...artistCard(artist), sub: null, size: COVER_STRIP }));
      const playlists = (results.playlists?.items ?? []).filter(Boolean).map(playlistCard);
      const albums = (results.albums?.items ?? []).filter(Boolean).map(albumCard);
      const shows = (results.shows?.items ?? []).filter(Boolean).map(showCard);
      if (artists.length) {
        view.append(
          el('h2', { class: 'section-title', text: 'Artistes' }),
          el('div', { class: 'cards is-strip', attrs: { role: 'list', 'aria-label': 'Artistes' } }, artists.map(card)),
        );
      }
      if (tracks.length) {
        view.append(el('h2', { class: 'section-title', text: 'Titres' }));
        await trackList(view, token, {
          load: async () => ({ tracks, size: tracks.length, hasMore: false }),
          playTrack: playQueue,
        }).ready;
        if (isStale(token)) return;
        if (results.tracks?.next) view.append(moreButton(() => show('track')));
      }
      cards(view, 'Playlists', playlists);
      cards(view, 'Albums', albums);
      cards(view, 'Podcasts', shows);
      if (artists.length + tracks.length + playlists.length + albums.length + shows.length === 0) nothing();
    },
  };

  const sameRoute = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function back() {
    if (!past.length) return;
    ahead.push(currentRoute);
    navigate(past.pop(), { remember: false });
  }

  function forward() {
    if (!ahead.length) return;
    past.push(currentRoute);
    navigate(ahead.pop(), { remember: false });
  }

  async function navigate(route, { remember = true } = {}) {
    const token = ++renderToken;
    closeMenus({ refocus: false });
    if (remember && currentRoute && !sameRoute(route, currentRoute)) {
      past.push(currentRoute);
      if (past.length > ROUTE_STACK_LIMIT) past.shift();
      ahead.length = 0;
    }
    currentRoute = route;
    saveButtons.clear();
    for (const cleanup of cleanups.splice(0)) cleanup();
    main.scrollTop = 0;
    onRouteChange(route);
    const view = el('div', { class: 'view' });
    clear(main);
    main.append(view);
    if (route.name !== 'settings') onLeave(mountScrollbar(main, view));
    const dropSkeleton = holdSkeleton(view, viewSkeleton(route.name));
    try {
      await VIEWS[route.name](view, route, token);
    } catch (error) {
      if (isStale(token)) return;
      log(`vue ${route.name} en erreur : ${describe(error)}`);
      view.append(notice(`Chargement impossible : ${error.message ?? error}`));
    } finally {
      dropSkeleton();
    }
    if (isStale(token)) return;
    log(`vue ${route.name} : ${view.querySelectorAll('.track').length} titres, ${view.querySelectorAll('.card').length} cartes`);
    markCurrent();
    pageShown(route, view);
  }

  onLikedChange(({ uri, liked }) => paintSaved(uri, liked));
  let markedKey = null;
  player.subscribe((state) => {
    const key = `${state.track?.uri} ${state.track?.linkedUri} ${state.paused}`;
    if (key !== markedKey) {
      markedKey = key;
      markCurrent();
    }
    rememberContextName(state);
    for (const watcher of watchers) watcher(state);
  });
  return { navigate, menus, toast, back, forward, current: () => currentRoute, canGoBack: () => past.length > 0, canGoForward: () => ahead.length > 0 };
}
