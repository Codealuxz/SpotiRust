import { get } from './api.js';
import { log } from './bridge.js';
import { el, pickImage } from './dom.js';
import { icon } from './icons.js';
import { loadPlaylists, readSidebarPins, isSidebarPinned, readFolders, toggleFolder, onLibraryChange, readPinned, loadPinnedDetails, readThumbStyle, LIKED_ID } from './library.js';
import { playlistCover } from './thumbs.js';
import { onSidebarPinsChange, onLikedChange } from './actions.js';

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
const ORDER_STORAGE_KEY = 'spotirust.sidebarOrder';
const ORDER_LIMIT = 2000;
const FOLDER_TOKEN = 'folder:';
const DRAG_THRESHOLD = 6;
const DRAG_SCROLL_EDGE = 36;
const DRAG_SCROLL_STEP = 10;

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
  const item = el('button', { class: 'nav-item has-thumb', on: { click: () => router.navigate({ name: 'playlist', id: pin.id }) } }, [
    playlistCover(pin, PLAYLIST_THUMB, 'cover nav-thumb'),
    el('span', { text: pin.name }),
  ]);
  router.menus.pinned(item, pin);
  loadPinnedDetails(pin.id).then((details) => {
    if (details?.name) item.lastChild.textContent = details.name;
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
  };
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
    name: folder.name,
    update(collapsed, size) {
      node.classList.toggle('is-open', !collapsed);
      node.setAttribute('aria-expanded', String(!collapsed));
      glyph.replaceChildren(icon(collapsed ? 'folder' : 'folderOpen', FOLDER_ICON));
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
  const liked = likedItem(router);
  navItems.set(LIKED_ID, liked.node);
  const built = new Map();
  const folderNodes = new Map();

  // Un élément n'est reconstruit que si son nom ou son image a changé ; il garde alors son état actif.
  function playlistNode(playlist, build = playlistItem) {
    const signature = `${build.name} ${playlist.name} ${playlist.images?.[0]?.url ?? ''} ${JSON.stringify(readThumbStyle(playlist.id))}`;
    const known = built.get(playlist.id);
    if (known?.signature === signature) return known.node;
    const node = build(playlist, router);
    for (const mark of ['is-active', 'is-playing']) node.classList.toggle(mark, Boolean(known?.node.classList.contains(mark)));
    built.set(playlist.id, { node, signature });
    navItems.set(`playlist:${playlist.id}`, node);
    return node;
  }

  function folderNode(folder, count) {
    let known = folderNodes.get(folder.id);
    if (known?.name !== folder.name) {
      known = folderItem(folder, router);
      folderNodes.set(folder.id, known);
    }
    known.update(folder.collapsed, count);
    return known.node;
  }

  function forgetMissing(folders, spotifyPins) {
    const ids = new Set([...playlists, ...spotifyPins].map((playlist) => playlist.id));
    for (const id of [...built.keys()].filter((key) => !ids.has(key))) {
      built.delete(id);
      navItems.delete(`playlist:${id}`);
    }
    const folderIds = new Set(folders.map((folder) => folder.id));
    for (const id of [...folderNodes.keys()].filter((key) => !folderIds.has(key))) folderNodes.delete(id);
  }

  const heads = new Map();
  const draggable = new WeakSet();
  let suppressClick = false;

  function dropTarget(clientY, dragged) {
    const others = [...heads.keys()].filter((node) => node !== dragged && node.isConnected);
    return others.find((node) => {
      const box = node.getBoundingClientRect();
      return clientY < box.top + box.height / 2;
    }) ?? null;
  }

  function commitOrder(dragged, before) {
    const tokens = [...container.children].filter((node) => heads.has(node)).map((node) => heads.get(node).token);
    const moved = heads.get(dragged).token;
    const rest = tokens.filter((token) => token !== moved);
    const index = before ? rest.indexOf(heads.get(before).token) : rest.length;
    rest.splice(index, 0, moved);
    localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify(rest));
    refresh();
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
      if (start.button !== 0 || !heads.has(node)) return;
      let dragging = false;
      let target = null;
      const mark = (next) => {
        target?.classList.remove('is-drop-before');
        container.classList.remove('is-drop-end');
        target = next;
        if (target) target.classList.add('is-drop-before');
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
        mark(dropTarget(event.clientY, node));
      };
      const finish = (event) => {
        node.removeEventListener('pointermove', onMove);
        node.removeEventListener('pointerup', finish);
        node.removeEventListener('pointercancel', finish);
        if (!dragging) return;
        const before = target;
        target?.classList.remove('is-drop-before');
        container.classList.remove('is-drop-end', 'is-sorting');
        node.classList.remove('is-dragging');
        node.style.transform = '';
        if (event.type === 'pointerup') {
          suppressClick = true;
          setTimeout(() => { suppressClick = false; }, 0);
          commitOrder(node, before);
        }
      };
      node.addEventListener('pointermove', onMove);
      node.addEventListener('pointerup', finish);
      node.addEventListener('pointercancel', finish);
    });
  }

  // Ordre : Titres likés s'il est épinglé, playlists Spotify, autres épinglées, dossiers et leur contenu, puis le reste dans l'ordre de la bibliothèque.
  function layout() {
    const pins = readSidebarPins();
    const folders = readFolders();
    const libraryIds = new Set(playlists.map((playlist) => playlist.id));
    const spotifyPins = readPinned().filter((pin) => !libraryIds.has(pin.id));
    forgetMissing(folders, spotifyPins);
    liked.restyle();
    const names = new Map([[LIKED_ID, LIKED_NAME], ...playlists.map((playlist) => [playlist.id, playlist.name])]);
    const nodeOf = (id) => (id === LIKED_ID ? liked.node : playlistNode(playlists.find((playlist) => playlist.id === id)));
    const rankOf = (id) => {
      if (id === LIKED_ID) return isSidebarPinned(LIKED_ID) ? -1 : pins.length;
      return pins.includes(id) ? pins.indexOf(id) : pins.length + 1;
    };
    const isPinned = (id) => rankOf(id) < pins.length;
    const ordered = (ids) => [...ids].sort((first, second) => rankOf(first) - rankOf(second));
    const place = (id, nested) => {
      const node = nodeOf(id);
      node.classList.toggle('is-nested', nested);
      markPinned(node, names.get(id), isPinned(id));
      return node;
    };
    const filed = new Set(folders.flatMap((folder) => folder.playlists));
    const loose = ordered([...names.keys()].filter((id) => !filed.has(id)));
    const block = (token, nodes) => ({ token, nodes });
    const folderBlocks = folders.map((folder) => {
      const content = ordered(folder.playlists.filter((id) => names.has(id)));
      return block(`${FOLDER_TOKEN}${folder.id}`, [folderNode(folder, content.length), ...(folder.collapsed ? [] : content.map((id) => place(id, true)))]);
    });
    const pinned = loose.filter(isPinned);
    const likedFirst = pinned[0] === LIKED_ID ? 1 : 0;
    const single = (id) => block(id, [place(id, false)]);
    const blocks = [
      ...pinned.slice(0, likedFirst).map(single),
      ...spotifyPins.map((pin) => block(pin.id, [playlistNode(pin, spotifyItem)])),
      ...pinned.slice(likedFirst).map(single),
      ...folderBlocks,
      ...loose.filter((id) => !isPinned(id)).map(single),
    ];
    // L'ordre choisi à la main passe avant l'ordre par défaut ; ce qui n'y figure pas encore reste à la suite.
    const custom = readOrder();
    const position = (token) => (custom.includes(token) ? custom.indexOf(token) : custom.length);
    const sorted = custom.length ? blocks.map((entry, index) => ({ entry, index })).sort((first, second) => position(first.entry.token) - position(second.entry.token) || first.index - second.index).map(({ entry }) => entry) : blocks;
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

  const subscriptions = [
    onSidebarPinsChange(() => watch(refresh)),
    onLibraryChange(() => watch(refresh)),
    onLikedChange(({ liked: value }) => watch(() => liked.count(value))),
  ];

  function watch(react) {
    if (container.isConnected) react();
    else subscriptions.forEach((stop) => stop());
  }
}
