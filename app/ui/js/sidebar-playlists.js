import { get } from './api.js';
import { log } from './bridge.js';
import { el, pickImage } from './dom.js';
import { icon } from './icons.js';
import { loadPlaylists, loadFollowedArtists, readSidebarPins, isSidebarPinned, setSidebarPin, readFolders, toggleFolder, moveToFolder, onLibraryChange, readPinned, loadPinnedDetails, readThumbStyle, readRecent, markRecent, orderRecent, contextKey, readArchives, LIKED_ID, EPISODES_ID, REWIND_ID } from './library.js';
import * as player from './player.js';
import { onBuild, buildOf } from './building.js';
import { playlistCover } from './thumbs.js';
import { onSidebarPinsChange, onLikedChange, onLikedTotal } from './actions.js';

const PLAYLIST_THUMB = 34;
const LIKED_PAGE = 50;
const PIN_ICON = 13;
const FOLDER_ICON = 17;
const CHEVRON_ICON = 13;
const REORDER_MS = 360;
const APPEAR_MS = 260;
const REORDER_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const PINNED_SUFFIX = 'épinglée';
const LIKED_NAME = 'Titres likés';
const LIKED_KIND = 'Playlist';
const EPISODES_NAME = 'Vos épisodes';
const EPISODES_KIND = 'Podcasts';
const REWIND_NAME = 'Rewind Machine';
const REWIND_KIND = 'Remonter le temps';
const ARTIST_KIND = 'Artiste';
const ARTIST_PREFIX = 'artist:';
const ORDER_STORAGE_KEY = 'spotirust.sidebarOrder';
const ORDER_LIMIT = 2000;
const FOLDER_TOKEN = 'folder:';
const DRAG_THRESHOLD = 6;
const DRAG_SCROLL_EDGE = 36;
const DRAG_SCROLL_STEP = 10;
// Part du haut et du bas d'un dossier qui replace au lieu de ranger dedans.
const FOLDER_DROP_EDGE = 0.22;

function readOrder() {
  try {
    const raw = JSON.parse(localStorage.getItem(ORDER_STORAGE_KEY));
    return Array.isArray(raw) ? raw.filter((token) => typeof token === 'string').slice(0, ORDER_LIMIT) : [];
  } catch (error) {
    log(`ordre de la colonne illisible (${error.message})`);
    return [];
  }
}

const pinMark = () => el('i', { class: 'nav-pin', attrs: { 'aria-hidden': 'true' } }, [icon('pinFilled', PIN_ICON)]);
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function playlistItem(playlist, router) {
  const item = el('button', { class: 'nav-item has-thumb', on: { click: () => router.navigate({ name: 'playlist', id: playlist.id }) } }, [
    playlistCover(playlist, PLAYLIST_THUMB, 'cover nav-thumb'),
    el('span', { text: playlist.name }),
    pinMark(),
  ]);
  router.menus.playlist(item, playlist);
  return item;
}

// Playlist générée par Spotify, épinglée par lien ou repérée dans l'historique : vignette dessinée, remplacée par la vraie image si l'API l'accorde.
function spotifyItem(pin, router) {
  const label = el('span', { text: pin.name });
  const item = el('button', { class: 'nav-item has-thumb', on: { click: () => router.navigate({ name: 'playlist', id: pin.id }) } }, [
    playlistCover(pin, PLAYLIST_THUMB, 'cover nav-thumb'),
    label,
    pinMark(),
  ]);
  router.menus.pinned(item, pin);
  loadPinnedDetails(pin.id).then((details) => {
    if (details?.name) label.textContent = details.name;
    if (pickImage(details?.images, PLAYLIST_THUMB)) item.firstChild.replaceWith(playlistCover({ ...pin, images: details.images }, PLAYLIST_THUMB, 'cover nav-thumb'));
  }, (error) => log(`vignette d’épingle indisponible : ${error.status ?? error.name}`));
  return item;
}

// « Titres likés » se présente comme une playlist de la liste, avec sa vignette et son total.
function likedItem(router) {
  const sub = el('div', { class: 'nav-sub', text: LIKED_KIND });
  const node = el('button', { class: 'nav-item has-thumb', on: { click: () => router.navigate({ name: LIKED_ID }) } }, [
    playlistCover({ id: LIKED_ID, name: LIKED_NAME }, PLAYLIST_THUMB, 'cover nav-thumb'),
    el('span', { class: 'nav-text' }, [el('div', { class: 'nav-name', text: LIKED_NAME }), sub]),
    pinMark(),
  ]);
  router.menus.liked(node);
  let total = null;

  function showTotal(value) {
    total = Math.max(0, value);
    sub.textContent = `${LIKED_KIND} · ${total} titre${total > 1 ? 's' : ''}`;
  }

  // Même première page que la vue des titres likés : une seule requête pour les deux.
  get('/v1/me/tracks', { limit: LIKED_PAGE, offset: 0 }).then(
    (page) => Number.isFinite(page?.total) && showTotal(page.total),
    (error) => log(`total des titres likés indisponible : ${error.status ?? error.name}`),
  );
  let shownStyle = JSON.stringify(readThumbStyle(LIKED_ID));
  return {
    node,
    restyle() {
      const style = JSON.stringify(readThumbStyle(LIKED_ID));
      if (style !== shownStyle) node.firstChild.replaceWith(playlistCover({ id: LIKED_ID, name: LIKED_NAME }, PLAYLIST_THUMB, 'cover nav-thumb'));
      shownStyle = style;
    },
    count(liked) {
      if (total !== null) showTotal(total + (liked ? 1 : -1));
    },
    setTotal(value) {
      if (Number.isFinite(value)) showTotal(value);
    },
  };
}

function namedItem({ cover, name, kind, onClick }) {
  return el('button', { class: 'nav-item has-thumb', on: { click: onClick } }, [
    cover,
    el('span', { class: 'nav-text' }, [el('div', { class: 'nav-name', text: name }), el('div', { class: 'nav-sub', text: kind })]),
    pinMark(),
  ]);
}

function artistItem(artist, router) {
  const cover = playlistCover({ id: artist.id, name: artist.name, images: artist.images }, PLAYLIST_THUMB, 'cover nav-thumb is-round');
  const node = namedItem({ cover, name: artist.name, kind: ARTIST_KIND, onClick: () => router.navigate({ name: 'artist', id: artist.id }) });
  router.menus.artist(node, artist);
  return node;
}

// Épisodes enregistrés : la « playlist » des podcasts, comme dans Spotify.
function episodesItem(router) {
  const cover = playlistCover({ id: EPISODES_ID, name: EPISODES_NAME }, PLAYLIST_THUMB, 'cover nav-thumb');
  const node = namedItem({ cover, name: EPISODES_NAME, kind: EPISODES_KIND, onClick: () => router.navigate({ name: EPISODES_ID }) });
  router.menus.episodes(node);
  return node;
}

// Rewind Machine : une playlist calculée, les titres likés ou rangés un mois choisi.
function rewindItem(router) {
  const cover = playlistCover({ id: REWIND_ID, name: REWIND_NAME }, PLAYLIST_THUMB, 'cover nav-thumb');
  const node = namedItem({ cover, name: REWIND_NAME, kind: REWIND_KIND, onClick: () => router.navigate({ name: REWIND_ID }) });
  router.menus.rewind(node);
  return node;
}

// L'en-tête d'un dossier est mis à jour sur place quand il se plie : le reconstruire lui ferait perdre le focus.
function folderItem(folder, router) {
  const glyph = el('i', { class: 'nav-glyph', attrs: { 'aria-hidden': 'true' } });
  const count = el('i', { class: 'nav-count', attrs: { 'aria-hidden': 'true' } });
  const node = el('button', { class: 'nav-item nav-folder', attrs: { title: folder.name }, on: { click: () => toggleFolder(folder.id) } }, [
    el('i', { class: 'nav-chevron', attrs: { 'aria-hidden': 'true' } }, [icon('chevron', CHEVRON_ICON)]),
    glyph,
    el('span', { text: folder.name }),
    count,
  ]);
  router.menus.folder(node, folder);
  return {
    node,
    signature: `${folder.name} ${folder.icon ?? ''}`,
    update(collapsed, size) {
      node.classList.toggle('is-open', !collapsed);
      node.setAttribute('aria-expanded', String(!collapsed));
      glyph.replaceChildren(icon(folder.icon ?? (collapsed ? 'folder' : 'folderOpen'), FOLDER_ICON));
      count.textContent = String(size);
    },
  };
}

function markPinned(item, name, pinned) {
  item.classList.toggle('is-pinned', pinned);
  if (pinned) item.setAttribute('aria-label', `${name}, ${PINNED_SUFFIX}`);
  else item.removeAttribute('aria-label');
}

function animateChanges(nodes, previousTops) {
  if (reducedMotion()) return;
  for (const node of nodes) {
    if (!previousTops.has(node)) {
      node.animate([{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], { duration: APPEAR_MS, easing: REORDER_EASING });
      continue;
    }
    const shift = previousTops.get(node) - node.getBoundingClientRect().top;
    if (shift) node.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: REORDER_MS, easing: REORDER_EASING });
  }
}

export async function fillPlaylists(container, router, navItems) {
  const playlists = await loadPlaylists();
  if (!container.isConnected) return;
  // Les artistes suivis arrivent après les playlists : la liste s'affiche sans les attendre.
  let artists = [];
  loadFollowedArtists().then((found) => {
    artists = found;
    watch(refresh);
  }, (error) => log(`artistes suivis indisponibles : ${error.status ?? error.name}`));
  const liked = likedItem(router);
  navItems.set(LIKED_ID, liked.node);
  const episodes = episodesItem(router);
  navItems.set(EPISODES_ID, episodes);
  const rewind = rewindItem(router);
  navItems.set(REWIND_ID, rewind);
  const built = new Map();
  const folderNodes = new Map();

  // Un élément n'est reconstruit que si son nom ou son image a changé ; il garde alors son état actif.
  function cachedNode(key, routeKey, signature, build) {
    const known = built.get(key);
    if (known?.signature === signature) return known.node;
    const node = build();
    for (const mark of ['is-active', 'is-playing']) node.classList.toggle(mark, Boolean(known?.node.classList.contains(mark)));
    built.set(key, { node, signature });
    navItems.set(routeKey, node);
    return node;
  }

  function playlistNode(playlist, build = playlistItem) {
    const signature = `${build.name} ${playlist.name} ${playlist.images?.[0]?.url ?? ''} ${JSON.stringify(readThumbStyle(playlist.id))}`;
    return cachedNode(playlist.id, `playlist:${playlist.id}`, signature, () => build(playlist, router));
  }

  function artistNode(artist) {
    const key = `${ARTIST_PREFIX}${artist.id}`;
    return cachedNode(key, key, `${artist.name} ${artist.images?.[0]?.url ?? ''}`, () => artistItem(artist, router));
  }

  function folderNode(folder, count) {
    let known = folderNodes.get(folder.id);
    if (known?.signature !== `${folder.name} ${folder.icon ?? ''}`) {
      known = folderItem(folder, router);
      folderNodes.set(folder.id, known);
    }
    known.update(folder.collapsed, count);
    return known.node;
  }

  function forgetMissing(folders, spotifyPins) {
    const keys = new Set([...playlists, ...spotifyPins].map((playlist) => playlist.id).concat(artists.map((artist) => `${ARTIST_PREFIX}${artist.id}`)));
    for (const key of [...built.keys()].filter((entry) => !keys.has(entry))) {
      built.delete(key);
      navItems.delete(key.startsWith(ARTIST_PREFIX) ? key : `playlist:${key}`);
    }
    const folderIds = new Set(folders.map((folder) => folder.id));
    for (const id of [...folderNodes.keys()].filter((key) => !folderIds.has(key))) folderNodes.delete(id);
  }

  const heads = new Map();
  // Playlists rangées dans un dossier ouvert : elles se glissent aussi, pour sortir du dossier.
  const nested = new Map();
  const draggable = new WeakSet();
  let topTokens = new Set();
  let suppressClick = false;

  function dropTarget(clientY, dragged) {
    const others = [...heads.keys()].filter((node) => node !== dragged && node.isConnected);
    return others.find((node) => {
      const box = node.getBoundingClientRect();
      return clientY < box.top + box.height / 2;
    }) ?? null;
  }

  const recentKeyOf = (key) => (key === LIKED_ID || key === EPISODES_ID || key === REWIND_ID || key.startsWith(ARTIST_PREFIX) ? key : `playlist:${key}`);

  // Le milieu d'un dossier fermé ou ouvert reçoit la playlist ; ses bords servent à replacer entre deux éléments.
  function folderUnder(clientY, dragged) {
    for (const [node, entry] of heads) {
      if (node === dragged || !entry.token.startsWith(FOLDER_TOKEN) || !node.isConnected) continue;
      const box = node.getBoundingClientRect();
      const margin = box.height * FOLDER_DROP_EDGE;
      if (clientY > box.top + margin && clientY < box.bottom - margin) return node;
    }
    return null;
  }

  function fileInto(key, folderId) {
    try {
      moveToFolder(key, folderId);
      return true;
    } catch (error) {
      router.toast?.(error.message);
      log(`glisser vers un dossier : ${error.message}`);
      return false;
    }
  }

  // Haut de la liste : épinglés et dossiers, dans l'ordre choisi. Dessous : le reste, la dernière écoute en tête, déplaçable aussi.
  // Déposé au-dessus d'un épinglé, un élément s'épingle ; un épinglé déposé plus bas se désépingle.
  // C'est l'élément juste au-dessus du point de dépôt qui décide : sous un épinglé (ou tout en haut), il reste ou devient épinglé ;
  // sous un non-épinglé, il est désépinglé.
  function commitOrder(moved, dragged, before) {
    const shownNodes = [...container.children].filter((node) => heads.has(node) && node !== dragged);
    const beforeIndex = before ? shownNodes.indexOf(before) : shownNodes.length;
    const above = beforeIndex > 0 ? heads.get(shownNodes[beforeIndex - 1]).token : null;
    const inTop = !above || topTokens.has(above);
    const isFolder = moved.startsWith(FOLDER_TOKEN);
    try {
      if (!isFolder) setSidebarPin(moved, inTop);
    } catch (error) {
      router.toast?.(error.message);
      log(`glisser : ${error.message}`);
      refresh();
      return;
    }
    const shown = [...container.children].filter((node) => heads.has(node)).map((node) => heads.get(node).token).filter((token) => token !== moved);
    const top = shown.filter((token) => topTokens.has(token));
    const rest = shown.filter((token) => !topTokens.has(token));
    if (inTop || isFolder) {
      const index = inTop ? (above ? top.indexOf(above) + 1 : 0) : top.length;
      top.splice(index, 0, moved);
      localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify([...top, ...readOrder().filter((token) => !top.includes(token))].slice(0, ORDER_LIMIT)));
      refresh();
      return;
    }
    const index = rest.indexOf(above) + 1;
    rest.splice(index, 0, moved);
    orderRecent(rest.map(recentKeyOf));
  }

  // Glisser une playlist ou un dossier pour le replacer ; un dossier emporte son contenu.
  function watchDrag(node) {
    if (draggable.has(node)) return;
    draggable.add(node);
    node.addEventListener('click', (event) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.stopImmediatePropagation();
      event.preventDefault();
    }, true);
    node.addEventListener('pointerdown', (start) => {
      if (start.button !== 0 || !(heads.has(node) || nested.has(node))) return;
      const token = heads.get(node)?.token ?? nested.get(node).key;
      const isFolder = token.startsWith(FOLDER_TOKEN);
      let dragging = false;
      let target = null;
      let into = null;
      const mark = (next, folder) => {
        target?.classList.remove('is-drop-before');
        into?.classList.remove('is-drop-into');
        container.classList.remove('is-drop-end');
        target = folder ? null : next;
        into = folder;
        if (into) into.classList.add('is-drop-into');
        else if (target) target.classList.add('is-drop-before');
        else container.classList.add('is-drop-end');
      };
      const onMove = (event) => {
        const shift = event.clientY - start.clientY;
        if (!dragging && Math.abs(shift) < DRAG_THRESHOLD) return;
        if (!dragging) {
          dragging = true;
          node.setPointerCapture(start.pointerId);
          node.classList.add('is-dragging');
          container.classList.add('is-sorting');
        }
        node.style.transform = `translateY(${shift}px)`;
        const scroller = container.closest('.sidebar-scroll') ?? container;
        const box = scroller.getBoundingClientRect();
        if (event.clientY < box.top + DRAG_SCROLL_EDGE) scroller.scrollTop -= DRAG_SCROLL_STEP;
        else if (event.clientY > box.bottom - DRAG_SCROLL_EDGE) scroller.scrollTop += DRAG_SCROLL_STEP;
        mark(dropTarget(event.clientY, node), isFolder ? null : folderUnder(event.clientY, node));
      };
      const finish = (event) => {
        node.removeEventListener('pointermove', onMove);
        node.removeEventListener('pointerup', finish);
        node.removeEventListener('pointercancel', finish);
        if (!dragging) return;
        const before = target;
        const folderNodeAt = into;
        target?.classList.remove('is-drop-before');
        into?.classList.remove('is-drop-into');
        container.classList.remove('is-drop-end', 'is-sorting');
        node.classList.remove('is-dragging');
        node.style.transform = '';
        if (event.type === 'pointerup') {
          suppressClick = true;
          setTimeout(() => { suppressClick = false; }, 0);
          const from = nested.get(node)?.folderId ?? null;
          if (folderNodeAt) {
            const folderId = heads.get(folderNodeAt).token.slice(FOLDER_TOKEN.length);
            if (folderId !== from) fileInto(token, folderId);
            else refresh();
          } else if (from === null || fileInto(token, null)) {
            commitOrder(token, node, before);
          }
        }
      };
      node.addEventListener('pointermove', onMove);
      node.addEventListener('pointerup', finish);
      node.addEventListener('pointercancel', finish);
    });
  }

  // Ordre : épinglés et dossiers dans l'ordre choisi, puis le reste du plus récemment écouté (ou replacé) au plus ancien.
  function layout() {
    const pins = readSidebarPins();
    const folders = readFolders();
    const libraryIds = new Set(playlists.map((playlist) => playlist.id));
    const spotifyPins = readPinned().filter((pin) => !libraryIds.has(pin.id));
    forgetMissing(folders, spotifyPins);
    liked.restyle();
    const artistsByKey = new Map(artists.map((artist) => [`${ARTIST_PREFIX}${artist.id}`, artist]));
    const spotifyByKey = new Map(spotifyPins.map((pin) => [pin.id, pin]));
    const names = new Map([
      [LIKED_ID, LIKED_NAME],
      [EPISODES_ID, EPISODES_NAME],
      [REWIND_ID, REWIND_NAME],
      ...spotifyPins.map((pin) => [pin.id, pin.name]),
      ...playlists.map((playlist) => [playlist.id, playlist.name]),
      ...artists.map((artist) => [`${ARTIST_PREFIX}${artist.id}`, artist.name]),
    ]);
    for (const { id } of readArchives()) names.delete(id);
    const nodeOf = (key) => {
      if (key === LIKED_ID) return liked.node;
      if (key === EPISODES_ID) return episodes;
      if (key === REWIND_ID) return rewind;
      if (artistsByKey.has(key)) return artistNode(artistsByKey.get(key));
      if (spotifyByKey.has(key)) return playlistNode(spotifyByKey.get(key), spotifyItem);
      return playlistNode(playlists.find((playlist) => playlist.id === key));
    };
    const isPinned = (key) => (key === LIKED_ID ? isSidebarPinned(LIKED_ID) : pins.includes(key));
    const recent = readRecent();
    const recentOf = (key) => recent[recentKeyOf(key)] ?? 0;
    const base = [...names.keys()];
    const byRecent = (keys) => [...keys].sort((first, second) => recentOf(second) - recentOf(first) || base.indexOf(first) - base.indexOf(second));
    const byPin = (keys) => [...keys].sort((first, second) => (first === LIKED_ID ? -1 : pins.indexOf(first)) - (second === LIKED_ID ? -1 : pins.indexOf(second)));
    nested.clear();
    const place = (key, inFolder = null) => {
      const node = nodeOf(key);
      node.classList.toggle('is-nested', Boolean(inFolder));
      if (inFolder) {
        nested.set(node, { key, folderId: inFolder });
        watchDrag(node);
      }
      markPinned(node, names.get(key), isPinned(key));
      return node;
    };
    const filed = new Set(folders.flatMap((folder) => folder.playlists));
    const loose = base.filter((key) => !filed.has(key));
    const block = (token, nodes) => ({ token, nodes });
    const single = (key) => block(key, [place(key)]);
    const top = [
      ...byPin(loose.filter(isPinned)).map(single),
      ...folders.map((folder) => {
        const content = byRecent(folder.playlists.filter((id) => names.has(id)));
        return block(`${FOLDER_TOKEN}${folder.id}`, [folderNode(folder, content.length), ...(folder.collapsed ? [] : content.map((id) => place(id, folder.id)))]);
      }),
    ];
    const custom = readOrder();
    const position = (token) => (custom.includes(token) ? custom.indexOf(token) : custom.length);
    const sortedTop = top.map((entry, index) => ({ entry, index })).sort((first, second) => position(first.entry.token) - position(second.entry.token) || first.index - second.index).map(({ entry }) => entry);
    const sorted = [...sortedTop, ...byRecent(loose.filter((key) => !isPinned(key))).map(single)];
    topTokens = new Set(sortedTop.map((entry) => entry.token));
    heads.clear();
    for (const entry of sorted) {
      heads.set(entry.nodes[0], entry);
      watchDrag(entry.nodes[0]);
    }
    return sorted.flatMap((entry) => entry.nodes);
  }

  function render() {
    const previousTops = new Map([...container.children].map((node) => [node, node.getBoundingClientRect().top]));
    const nodes = layout();
    // Déplacer l'élément qui a le focus le lui fait perdre : il lui est rendu après le tri.
    const focused = container.contains(document.activeElement) ? document.activeElement : null;
    container.replaceChildren(...nodes);
    if (focused?.isConnected) focused.focus({ preventScroll: true });
    return { nodes, previousTops };
  }

  render().nodes.forEach((item, index) => item.style.setProperty('--i', index));

  function refresh() {
    // Déplacer un nœud rejouerait son animation d'entrée : la liste est marquée comme posée avant le tri.
    container.classList.add('is-settled');
    const { nodes, previousTops } = render();
    animateChanges(nodes, previousTops);
  }

  // Ce qui se met à jouer remonte en tête du reste de la liste.
  let playingKey = null;
  const subscriptions = [
    player.subscribe((state) => {
      const key = state.track ? contextKey(state.context?.uri) : null;
      if (!key || key === playingKey) return;
      playingKey = key;
      markRecent(key);
    }),
    onSidebarPinsChange(() => watch(refresh)),
    onBuild((id) => watch(() => navItems.get(`playlist:${id}`)?.classList.toggle('is-building', Boolean(buildOf(id))))),
    onLibraryChange(() => watch(refresh)),
    onLikedChange(({ liked: value }) => watch(() => liked.count(value))),
    onLikedTotal((value) => watch(() => liked.setTotal(value))),
  ];

  function watch(react) {
    if (container.isConnected) react();
    else subscriptions.forEach((stop) => stop());
  }
}
