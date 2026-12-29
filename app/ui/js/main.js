import { initUpdates } from './update.js';
import { initOutputEq } from './output-eq.js';
import { initDesk } from './desk.js';
import { openPalette } from './palette.js';
import { initListenbrainz } from './listenbrainz.js';
import { initAccountSync } from './account-sync.js';
import { scheduleMixes } from './mixes.js';
import { initRoulette } from './roulette.js';
import { initOutputPause } from './output-pause.js';
import { initMediaPause } from './media-pause.js';
import { initCaptureAccess } from './capture-access.js';
import { initCoverTheme } from './cover-theme.js';
import { initSmartShuffle, cycleShuffle, isSmartShuffle, isRecommended, onSmartShuffle, shuffleLabel, paintRecoTitle } from './smart-shuffle.js';
import { loadSmart, scheduleSmartSync } from './smart.js';
import { request, send, on, log } from './bridge.js';
import { el, clear, formatDuration, artistNames, cover, fuse } from './dom.js';
import { createScale } from './scale.js';
import { windowControls, initWindowFrame } from './window-frame.js';
import { IS_WINDOWS } from './platform.js';
import { icon, logo } from './icons.js';
import * as player from './player.js';
import { createRouter } from './views.js';
import { clearLibrary, loadProfile, loadPlaylists, contextKey } from './library.js';
import { isLiked, showSaved, onLikedChange } from './actions.js';
import { isOverlayOpen, openMenu } from './menu.js';
import { fillPlaylists } from './sidebar-playlists.js';
import { getKaraoke, getSettings, effectiveRate } from './fx.js';
import { createEffectsButton, addSpotifyApp, listSpotifyApps, useSpotifyApp } from './fx-ui.js';
import { createSidePanel } from './sidepanel.js';
import { createFlowBackground } from './flow-bg.js';
import { applyTheme } from './theme.js';
import { initToast } from './toast.js';
import { initPlugins, pluginSlot, pluginTabs, onPluginTabs, markSlots, sbmExpired } from './plugins.js';
import { initHaptics } from './haptics.js';
import { createJamButton } from './jam-ui.js';
import { SEEK_STEP_MS, shortcutFor } from './shortcuts.js';

// Réécrire un texte identique modifie quand même la page : la barre de lecture est repeinte deux fois par seconde.
const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

applyTheme();

const SEARCH_DEBOUNCE_MS = 320;
const TOAST_DURATION_MS = 4200;
const TOAST_LEAVE_MS = 260;
const MAIN_NAV = [
  { name: 'home', label: 'Accueil', icon: 'home' },
  { name: 'playlists', label: 'Playlists', icon: 'list' },
  { name: 'albums', label: 'Albums', icon: 'disc' },
];
const ROUTE_STORAGE_KEY = 'spotirust.lastRoute';
const PLAIN_ROUTES = ['home', 'liked', 'episodes', 'playlists', 'albums', 'artists', 'shows', 'settings', 'profile', 'recent', 'retro', 'stats', 'rewind', 'archives'];
const ENTITY_ROUTES = ['playlist', 'album', 'artist', 'show'];
const ROUTE_ID_PATTERN = /^[0-9A-Za-z]{22}$/;
const HOME_ROUTE = { name: 'home' };
const CARD_LOGO = 56;
const BRAND_LOGO = 24;
const NOW_COVER = 56;
const NOW_DEVICE_ICON = 12;
const NOW_SPARK = 15;
const SAVE_ICON = 24;
const VOLUME_STEP = 0.1;
const NEW_LABEL = 'Créer une playlist ou un dossier';
const PLAYER_MESSAGES = {
  account_error: 'Compte Premium requis pour la lecture.',
  authentication_error: 'Authentification du lecteur refusée.',
  initialization_error: 'Lecture protégée indisponible dans cette vue.',
  playback_error: 'Erreur de lecture.',
  license_refused: 'Spotify refuse de lancer les titres en ce moment. Lecture arrêtée, réessaie dans quelques minutes.',
  backup_missing: 'Spotify refuse de lancer les titres en ce moment, et celui-ci est introuvable sur Crossfade.',
  backup_expired: 'Spotify refuse de lancer les titres, et ta connexion Crossfade a expiré. Reconnecte-toi dans Réglages, page Crossfade.',
  sdk_unreachable: 'Lecteur Spotify injoignable.',
  logged_out: 'Session expirée.',
};

const app = document.getElementById('app');
let shell = null;
let sidePanel = null;
let shortcuts = null;

window.addEventListener('error', (event) => log(`erreur js : ${event.message} (${event.filename}:${event.lineno})`));
window.addEventListener('unhandledrejection', (event) => log(`promesse rejetée : ${event.reason?.message ?? event.reason}`));
document.addEventListener('securitypolicyviolation', (event) => log(`csp : ${event.violatedDirective} ${event.blockedURI}`));

function toast(message) {
  document.querySelector('.toast')?.remove();
  const node = el('div', { class: 'toast', text: message, attrs: { role: 'status' } });
  document.body.append(node);
  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), TOAST_LEAVE_MS);
  }, TOAST_DURATION_MS);
}

const report = (error) => toast(error.message ?? String(error));

// Dernière vue ouverte, rouverte au lancement. Une recherche n'est pas mémorisée : l'accueil la remplace.
function readLastRoute() {
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(ROUTE_STORAGE_KEY) ?? 'null');
  } catch {
    log('dernière vue illisible : JSON invalide');
    return HOME_ROUTE;
  }
  if (PLAIN_ROUTES.includes(stored?.name)) return { name: stored.name };
  if (ENTITY_ROUTES.includes(stored?.name) && typeof stored.id === 'string' && ROUTE_ID_PATTERN.test(stored.id)) return { name: stored.name, id: stored.id };
  return HOME_ROUTE;
}

function rememberRoute(route) {
  const known = PLAIN_ROUTES.includes(route.name) || ENTITY_ROUTES.includes(route.name);
  try {
    localStorage.setItem(ROUTE_STORAGE_KEY, JSON.stringify(known ? { name: route.name, id: route.id } : HOME_ROUTE));
  } catch (error) {
    log(`dernière vue non mémorisée : ${error.name}`);
  }
}

const BOOT_LABEL = 'Chargement de SpotiRust';
const BOOT_FALLBACK_COLOR = '#1ed760';
const BOOT_HOLD_MS = 350;
// Un démarrage rapide n'a pas besoin du loader animé : son module n'est chargé que si l'attente dure.
const BOOT_LOADER_DELAY_MS = 400;
// Fenêtre masquée depuis ce délai : l'app rend la mémoire qu'elle peut recalculer plus tard.
const IDLE_AFTER_MS = 30000;
// L'écran de démarrage ne reste que quelques secondes : en pleine définition, son fond pèse des dizaines de Mo pour rien.
const BOOT_PIXEL_RATIO = 0.75;
const BOOT_LEAVE_MS = 420;
const BOOT_TIMEOUT_MS = 10000;
const LOGIN_POINTS = [
  'La connexion se fait dans ton navigateur, sur la page de Spotify.',
  'Aucun mot de passe ne passe par cette app.',
  'Un compte Spotify Premium est nécessaire pour la lecture.',
];
const ACCOUNT_LABEL = 'Compte';
const BACK_LABEL = 'Page précédente';
const FORWARD_LABEL = 'Page suivante';
const HISTORY_ICON = 15;
const ACCOUNT_AVATAR = 64;
// Rang de la page « Effets » dans l'onglet Son des réglages.
const EFFECTS_PAGE = 1;

// Photo de profil Spotify au coin de la colonne de gauche : ouvre le menu du compte.
function accountButton(router) {
  let name = ACCOUNT_LABEL;
  const button = el('button', {
    class: 'account',
    attrs: { type: 'button', title: ACCOUNT_LABEL, 'aria-label': ACCOUNT_LABEL, 'aria-haspopup': 'menu' },
    on: {
      click: () => openMenu([
        { heading: name },
        { label: 'Profil', icon: 'disc', onSelect: () => router.navigate({ name: 'profile' }) },
        { label: 'Compte', icon: 'user', onSelect: () => router.navigate({ name: 'settings', tab: 'account' }) },
        { separator: true },
        { label: 'Statistiques d’écoute', icon: 'chart', onSelect: () => router.navigate({ name: 'stats' }) },
        { label: 'Rétrospective', icon: 'sparkle', onSelect: () => router.navigate({ name: 'retro' }) },
        { label: 'Contenu récent', icon: 'queue', onSelect: () => router.navigate({ name: 'recent' }) },
        { label: 'Archives', icon: 'archive', onSelect: () => router.navigate({ name: 'archives' }) },
        { separator: true },
        { label: 'Préférences', icon: 'sliders', onSelect: () => router.navigate({ name: 'settings' }) },
        { separator: true },
        { label: 'Déconnexion', icon: 'logout', onSelect: () => send('logout') },
      ], { label: ACCOUNT_LABEL, anchor: button, below: true }),
    },
  }, [icon('user', 16)]);
  loadProfile().then((user) => {
    if (typeof user?.display_name === 'string' && user.display_name) name = user.display_name;
    const url = user?.images?.find((image) => typeof image?.url === 'string')?.url;
    if (!url) return;
    const image = el('img', { attrs: { src: url, alt: '', width: ACCOUNT_AVATAR, height: ACCOUNT_AVATAR } });
    image.addEventListener('load', () => button.replaceChildren(image), { once: true });
  }, (error) => log(`profil indisponible : ${error.status ?? error.name}`));
  return button;
}

function titlebar() {
  // Un double-clic agrandit la fenêtre, comme sur une barre de titre native.
  return el('div', { class: 'titlebar', on: { mousedown: (event) => send(event.detail === 2 ? 'zoom' : 'drag') } }, IS_WINDOWS ? [windowControls()] : []);
}

// Écran d'attente au lancement : il reste tant que le compte, la bibliothèque et le lecteur ne sont pas prêts,
// et s'efface de lui-même au bout du délai pour ne jamais bloquer l'app.
function showBoot() {
  const playerReady = new Promise((resolve) => {
    const stop = player.subscribe((state) => {
      if (!state.ready) return;
      resolve();
      queueMicrotask(() => stop?.());
    });
  });
  const steps = [loadProfile(), loadPlaylists(), playerReady];
  const slot = el('div', { class: 'boot-loader' });
  const node = el('div', { class: 'boot', attrs: { role: 'status', 'aria-live': 'polite', 'aria-label': BOOT_LABEL } }, [createFlowBackground('login-flow', { maxPixelRatio: BOOT_PIXEL_RATIO }), slot]);
  let unmount = null;
  let closed = false;
  const loaderTimer = setTimeout(() => import('./trame-loader.js').then(({ mountBootLoader }) => {
    if (closed) return;
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || BOOT_FALLBACK_COLOR;
    unmount = mountBootLoader(slot, accent);
    slot.classList.add('is-ready');
  }, (error) => log(`démarrage : loader indisponible (${error.name})`)), BOOT_LOADER_DELAY_MS);
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(loaderTimer);
    node.classList.add('is-leaving');
    setTimeout(() => {
      unmount?.();
      node.remove();
    }, BOOT_LEAVE_MS);
  };
  let finished = 0;
  steps.forEach((done, index) => {
    done.catch((error) => log(`démarrage : étape ${index + 1} en échec (${error.status ?? error.name})`)).finally(() => {
      finished += 1;
      if (finished === steps.length) setTimeout(close, BOOT_HOLD_MS);
    });
  });
  setTimeout(close, BOOT_TIMEOUT_MS);
  return node;
}

function renderLogin() {
  shell = null;
  clear(app);
  const buttonLabel = el('span', { text: 'Se connecter avec Spotify' });
  let hasApp = true;
  const button = el('button', { class: 'button login-button', on: { click: () => (hasApp ? send('login') : addSpotifyApp()) } }, [buttonLabel, icon('play', 14)]);
  listSpotifyApps().then((data) => {
    hasApp = Boolean(data.apps?.some((entry) => entry.active));
    if (hasApp) return;
    button.hidden = true;
    const setup = loginSetup(data.redirectUri, () => {
      // L'app est reliée : la page redevient la page de connexion normale, et la connexion part tout de suite.
      hasApp = true;
      setup.replaceWith(pointsList);
      button.hidden = false;
      send('login');
    });
    pointsList.replaceWith(setup);
  });
  const points = LOGIN_POINTS.map((text) => el('li', {}, [icon('check', 16), el('span', { text })]));
  const pointsList = el('ul', { class: 'login-points' }, points);
  app.append(titlebar(), el('main', { class: 'login' }, [
    createFlowBackground('login-flow'),
    el('div', { class: 'login-card' }, [
      logo(CARD_LOGO),
      el('h1', {}, [document.createTextNode('Spoti'), el('span', { text: 'Rust' })]),
      el('p', { text: 'Ton Spotify, dans une app légère : effets audio, paroles mot par mot, radios et miniatures à ta façon.' }),
      button,
      pointsList,
      loginApp(),
    ]),
  ]));
}

const COPY_RESET_MS = 1600;

const CLIENT_ID_PATTERN = /^[0-9a-f]{32}$/;
const SETUP_STEPS = [
  'Crée une app sur le tableau de bord de Spotify.',
  'Colle l’adresse ci-dessous dans « Redirect URIs » et coche « Web API » et « Web Playback SDK ».',
  'Copie son Client ID et colle-le ici.',
];

// Sans aucune app Spotify, rien ne peut se connecter : un seul champ, et la connexion part dès qu'il est validé.
function loginSetup(redirectUri, onLinked) {
  const copy = el('button', { class: 'login-app-link', text: 'Copier', attrs: { type: 'button' } });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(redirectUri);
      copy.textContent = 'Copiée';
    } catch {
      copy.textContent = 'Sélectionne-la à la main';
    }
    setTimeout(() => { copy.textContent = 'Copier'; }, COPY_RESET_MS);
  });
  const input = el('input', {
    class: 'login-input',
    attrs: { type: 'text', placeholder: 'Client ID', maxlength: '40', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', 'aria-label': 'Client ID de ton app Spotify' },
  });
  const submitLabel = el('span', { text: 'Se connecter' });
  const submit = el('button', { class: 'button login-button', attrs: { type: 'submit', disabled: '' } }, [submitLabel, icon('play', 14)]);
  const hint = el('p', { class: 'login-hint', attrs: { role: 'status', 'aria-live': 'polite' } });
  const cleaned = () => input.value.trim().toLowerCase();
  const showHint = (text, error = false) => {
    hint.textContent = text;
    hint.classList.toggle('is-error', error);
  };
  input.addEventListener('input', () => {
    const value = cleaned();
    const valid = CLIENT_ID_PATTERN.test(value);
    submit.disabled = !valid;
    input.classList.toggle('is-valid', valid);
    showHint(value && !valid ? `${value.length} caractères sur 32 (chiffres et lettres de a à f)` : '');
  });
  const form = el('form', { class: 'login-form' }, [input, submit]);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    input.disabled = true;
    submit.classList.add('is-busy');
    submitLabel.textContent = 'Connexion…';
    const reply = await request('app_add', { client_id: cleaned(), name: '' }).catch((error) => ({ error: error.message }));
    if (reply?.error) {
      submit.disabled = false;
      input.disabled = false;
      submit.classList.remove('is-busy');
      submitLabel.textContent = 'Se connecter';
      showHint(reply.error, true);
      input.focus();
      return;
    }
    onLinked();
  });
  requestAnimationFrame(() => input.focus());
  return el('div', { class: 'login-setup' }, [
    el('h2', { class: 'login-setup-title', text: 'Relie ton app Spotify' }),
    el('ol', { class: 'login-steps' }, SETUP_STEPS.map((text) => el('li', { text }))),
    el('button', { class: 'login-dashboard', attrs: { type: 'button' }, on: { click: () => send('open_spotify_dashboard') } }, [
      el('span', { text: 'Créer l’app sur Spotify' }),
      icon('link', 14),
    ]),
    el('div', { class: 'login-uri' }, [el('code', { text: redirectUri }), copy]),
    form,
    hint,
  ]);
}

// Sans app reliée, la page de connexion reste le seul endroit d'où en choisir une autre.
function loginApp() {
  const label = el('span', { class: 'login-app-name' });
  const back = el('button', { class: 'login-app-link', text: 'Revenir à l’app fournie', attrs: { type: 'button', hidden: true } });
  const own = el('button', { class: 'login-app-link', text: 'Utiliser ma propre app Spotify', attrs: { type: 'button' }, on: { click: () => addSpotifyApp() } });
  listSpotifyApps().then((data) => {
    const active = data.apps?.find((entry) => entry.active);
    const builtIn = data.apps?.find((entry) => entry.builtIn);
    // Sans app reliée, le champ de la page fait déjà ce travail.
    own.hidden = !active;
    if (!active || !builtIn || active.builtIn) return;
    label.textContent = `App Spotify : ${active.name}`;
    back.hidden = false;
    back.addEventListener('click', () => useSpotifyApp(builtIn.clientId));
  });
  return el('div', { class: 'login-app' }, [label, own, back]);
}

const DEFAULT_VOLUME = 0.7;
const WHEEL_VOLUME_STEP = 0.04;
const MUTE_ICON = 15;

// Le karaoké fait sortir le son en retard : la lecture est en avance sur ce qu'on entend.
function heardPosition(position, state) {
  const karaoke = getKaraoke();
  if (karaoke.state !== 'ready' || !(karaoke.latency > 0) || !(getSettings().karaoke > 0) || state.paused) return null;
  return Math.max(0, position - karaoke.latency * effectiveRate());
}

function controlButton(name, label, onClick, extraClass = '') {
  return el('button', {
    class: `control ${extraClass}`.trim(),
    attrs: { title: label, 'aria-label': label },
    on: { click: () => Promise.resolve(onClick()).catch(report) },
  }, [icon(name, name === 'play' || name === 'pause' ? 18 : 17)]);
}

function buildPlayerBar(router, extraControls, { onOpenNow }) {
  const nowCover = el('div', { class: 'now-cover fuse' });
  const nowName = el('div', { class: 'now-name', attrs: { role: 'button', tabindex: '0', title: 'Afficher En cours' }, on: { click: onOpenNow, keydown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpenNow(); } } } });
  const nowArtist = el('div', { class: 'now-artist' });
  const nowDeviceName = el('span');
  const nowDevice = el('div', { class: 'now-device', attrs: { hidden: '' } }, [icon('speaker', NOW_DEVICE_ICON), nowDeviceName]);
  let shownDevice = null;
  let shownTrack = null;
  const save = router.menus.saveButton(() => shownTrack, { className: 'control', size: SAVE_ICON });
  const shuffle = controlButton('shuffle', 'Lecture aléatoire', cycleShuffle);
  shuffle.append(el('span', { class: 'control-spark', attrs: { 'aria-hidden': 'true' } }, [icon('sparkle', 9)]));
  const previous = controlButton('previous', 'Titre précédent', player.previous);
  const toggle = controlButton('play', 'Lecture', player.toggle, 'is-primary');
  const next = controlButton('next', 'Titre suivant', player.next);
  const repeat = controlButton('repeat', 'Répéter', player.cycleRepeat);
  const elapsed = el('time', { text: '0:00' });
  const total = el('time', { text: '0:00' });
  const seek = createScale({
    onChange: (ratio) => { elapsed.textContent = formatDuration(ratio * player.getState().duration); },
    onCommit: (ratio) => player.seek(Math.round(ratio * player.getState().duration)).catch(report),
  });
  let volumeBeforeMute = null;
  const toggleMute = () => {
    const { volume } = player.getState();
    if (volume > 0) {
      volumeBeforeMute = volume;
      return player.setVolume(0);
    }
    return player.setVolume(volumeBeforeMute ?? DEFAULT_VOLUME);
  };
  const mute = el('button', { class: 'volume-mute', attrs: { type: 'button' }, on: { click: () => toggleMute().catch(report) } }, [icon('volume', MUTE_ICON)]);
  const volume = createScale({ onChange: (ratio) => player.setVolume(ratio).catch(report) });

  const volumeBadge = el('div', { class: 'volume' }, [mute, volume.node]);
  volumeBadge.addEventListener('wheel', (event) => {
    event.preventDefault();
    const { volume: level } = player.getState();
    const next = Math.min(1, Math.max(0, level - Math.sign(event.deltaY || event.deltaX) * WHEEL_VOLUME_STEP));
    if (next !== level) player.setVolume(next).catch(report);
  }, { passive: false });

  let shownUri = null;
  let shownPaused = null;
  let shownMuted = null;

  // Un like en cours garde la main : la réponse d'une lecture lancée avant lui ne doit pas l'effacer.
  async function refreshLiked(uri) {
    const value = await isLiked(uri);
    if (shownUri === uri && !save.dataset.busy) showSaved(save, value);
  }

  keepUntilLogout(onLikedChange(({ uri, liked }) => {
    if (uri === shownUri || uri === shownTrack?.linkedUri) showSaved(save, liked);
  }));

  function showTrack(track) {
    router.menus.closeSavePanel(save);
    shownTrack = track ?? null;
    shownUri = track?.uri ?? null;
    fuse(nowCover, track ? cover(track.album?.images, NOW_COVER) : el('div', { class: 'cover' }), { flip: true, reverse: player.wentBack() });
    paintRecoTitle(nowName, track?.name ?? '', Boolean(track && isRecommended(track.uri)), NOW_SPARK);
    nowName.classList.remove('now-swap');
    void nowName.offsetWidth;
    nowName.classList.add('now-swap');
    clear(nowArtist);
    if (track) {
      const artist = track.artists[0];
      const artistId = artist?.uri?.split(':')[2];
      nowArtist.append(artistId
        ? el('button', { class: 'link', text: artistNames(track.artists), on: { click: () => router.navigate({ name: 'artist', id: artistId }) } })
        : document.createTextNode(artistNames(track.artists)));
      showSaved(save, false);
      refreshLiked(track.uri).catch((error) => log(`état du like indisponible : ${error.message}`));
    }
    save.disabled = !track;
  }

  const showPlayer = (state) => {
    if ((state.track?.uri ?? null) !== shownUri) showTrack(state.track);
    if (!state.track) {
      const message = state.error ? PLAYER_MESSAGES[state.error] ?? 'Erreur du lecteur.' : state.ready ? 'Choisis un titre pour lancer la lecture.' : 'Connexion du lecteur…';
      paintRecoTitle(nowName, message, false);
    }
    if (state.paused !== shownPaused) {
      shownPaused = state.paused;
      toggle.replaceChildren(icon(state.paused ? 'play' : 'pause', 18));
      const label = state.paused ? 'Lecture' : 'Pause';
      toggle.title = label;
      toggle.setAttribute('aria-label', label);
    }
    toggle.classList.toggle('is-starting', state.starting);
    toggle.setAttribute('aria-busy', String(state.starting));
    const muted = state.volume === 0;
    if (muted !== shownMuted) {
      shownMuted = muted;
      mute.replaceChildren(icon(muted ? 'volumeMuted' : 'volume', MUTE_ICON));
      mute.classList.toggle('is-muted', muted);
      const label = muted ? 'Rétablir le son' : 'Couper le son';
      mute.title = label;
      mute.setAttribute('aria-label', label);
    }
    const position = player.currentPosition();
    seek.set(state.duration ? position / state.duration : 0);
    const heard = heardPosition(position, state);
    seek.setHeard(heard === null || !state.duration ? null : heard / state.duration);
    if (!seek.node.classList.contains('is-dragging')) setText(elapsed, formatDuration(heard ?? position));
    setText(total, formatDuration(state.duration));
    volume.set(state.volume);
    paintShuffle();
    repeat.classList.toggle('is-on', state.repeat !== 'off');
    repeat.classList.toggle('is-track', state.repeat === 'track');
    const device = state.remote?.name ?? null;
    if (device !== shownDevice) {
      shownDevice = device;
      nowDevice.hidden = !device;
      nowDeviceName.textContent = device ? `Écoute sur ${device}` : '';
    }
    // Lecteur déchargé après une longue pause ou en reconnexion : le titre reste jouable, le clic le recharge.
    const disabled = !state.track || !(state.ready || state.remote || state.pending);
    for (const button of [shuffle, previous, toggle, next, repeat]) if (button.disabled !== disabled) button.disabled = disabled;
  };
  function paintShuffle() {
    const label = shuffleLabel();
    shuffle.classList.toggle('is-on', player.getState().shuffle);
    shuffle.classList.toggle('is-smart', isSmartShuffle());
    if (shuffle.title !== label) {
      shuffle.title = label;
      shuffle.setAttribute('aria-label', label);
    }
  }
  keepUntilLogout(onSmartShuffle(paintShuffle));
  keepUntilLogout(player.subscribe(showPlayer));
  keepUntilLogout(player.onUpcoming((track) => {
    import('./lyrics.js').then(({ prefetchLyrics }) => prefetchLyrics(track, track.duration_ms)).catch((error) => log(`paroles : préchargement impossible (${error.message})`));
  }));
  keepUntilLogout(player.onTick(showPlayer));
  // Le lecteur ne donne sa position que deux fois par seconde : entre deux, la barre avance à chaque image.
  let glide = 0;
  const glideSeek = () => {
    const state = player.getState();
    if (state.paused || !state.duration || !seek.node.isConnected) {
      glide = 0;
      return;
    }
    if (!seek.node.classList.contains('is-dragging')) seek.set(player.currentPosition() / state.duration);
    glide = requestAnimationFrame(glideSeek);
  };
  keepUntilLogout(player.subscribe((state) => {
    if (!state.paused && !glide) glide = requestAnimationFrame(glideSeek);
  }));

  const now = el('div', { class: 'now' }, [nowCover, el('div', { class: 'now-text' }, [nowName, nowArtist, nowDevice]), save]);
  router.menus.track(now, () => shownTrack);

  return el('footer', { class: 'player' }, [
    now,
    el('div', { class: 'transport' }, [
      el('div', { class: 'controls' }, [shuffle, previous, toggle, next, repeat]),
      el('div', { class: 'seek' }, [elapsed, seek.node, total]),
    ]),
    el('div', { class: 'side' }, [...extraControls, volumeBadge]),
  ]);
}

function focusSearch(input) {
  input.focus();
  input.select();
}

const nudgeVolume = (delta) => player.setVolume(player.getState().volume + delta);

function nudgePosition(delta) {
  const { track, duration } = player.getState();
  if (!track || !duration) return null;
  return player.seek(Math.min(Math.max(0, player.currentPosition() + delta), Math.max(0, duration - 1)));
}

const SHORTCUT_ACTIONS = {
  toggle: () => player.toggle(),
  seekBack: () => nudgePosition(-SEEK_STEP_MS),
  seekForward: () => nudgePosition(SEEK_STEP_MS),
  previous: () => player.previous(),
  next: () => player.next(),
  volumeUp: () => nudgeVolume(VOLUME_STEP),
  volumeDown: () => nudgeVolume(-VOLUME_STEP),
  like: ({ router }) => router.menus.toggleLiked(player.getState().track),
  search: ({ router }) => openPalette(router),
  searchQuick: ({ input }) => focusSearch(input),
};
const ARROW_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
const ownsArrows = (target) => target instanceof Element && target.closest('[role="slider"]') !== null;

const isTyping = (target) => target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target?.isContentEditable === true;

// Raccourcis globaux, écoutés sur le document pour répondre même sans focus dans l'interface.
// Rien n'est capté pendant une saisie, ni tant qu'un menu ou une fenêtre de dialogue est ouvert.
function watchShortcuts(router, input) {
  shortcuts?.abort();
  shortcuts = new AbortController();
  document.addEventListener('keydown', (event) => {
    if (isTyping(event.target) || isOverlayOpen() || document.body.classList.contains('is-binding')) return;
    const shortcut = shortcutFor(event);
    if (!shortcut || (event.repeat && !shortcut.repeats)) return;
    if (event.key === ' ' && event.target instanceof HTMLButtonElement) return;
    if (!event.metaKey && ARROW_KEYS.includes(event.key) && ownsArrows(event.target)) return;
    const action = SHORTCUT_ACTIONS[shortcut.id];
    event.preventDefault();
    Promise.resolve(action({ router, input })).catch(report);
  }, { signal: shortcuts.signal });
}

// Les écouteurs de l'interface connectée tiennent son DOM en vie : ils partent avec elle à la déconnexion.
const shellListeners = [];
const keepUntilLogout = (stop) => shellListeners.push(stop);

function renderShell() {
  clear(app);
  const main = el('main', { class: 'main' });
  const nav = el('nav', { class: 'nav is-idle' }, [el('i', { class: 'nav-glide' })]);
  const navItems = new Map();
  const historyButton = (label, onClick, className) => el('button', { class: `history-button ${className}`, attrs: { type: 'button', title: label, 'aria-label': label, disabled: true }, on: { click: onClick } }, [icon('chevron', HISTORY_ICON)]);
  const goBack = historyButton(BACK_LABEL, () => router.back(), 'is-back');
  const goForward = historyButton(FORWARD_LABEL, () => router.forward(), 'is-forward');
  const router = createRouter(main, {
    toast,
    onLogout: () => send('logout'),
    onRouteChange: (route) => {
      // Le routeur a déjà mis son historique à jour quand il prévient.
      queueMicrotask(() => {
        goBack.disabled = !router.canGoBack();
        goForward.disabled = !router.canGoForward();
      });
      rememberRoute(route);
      document.documentElement.classList.toggle('in-settings', route.name === 'settings');
      const key = route.id ? `${route.name}:${route.id}` : route.name;
      for (const [name, item] of navItems) item.classList.toggle('is-active', name === key);
      const active = MAIN_NAV.findIndex((entry) => entry.name === key);
      nav.classList.toggle('is-idle', active < 0);
      if (active >= 0) nav.style.setProperty('--active', active);
    },
  });

  const navButton = (name, label, iconName) => {
    const item = el('button', { class: 'nav-item', on: { click: () => router.navigate({ name }) } }, [icon(iconName, 17), el('span', { text: label })]);
    navItems.set(name, item);
    return item;
  };

  nav.append(...MAIN_NAV.map((entry) => navButton(entry.name, entry.label, entry.icon)));
  const pluginNav = el('div', { class: 'plugin-nav' });
  const fillPluginNav = (list) => {
    for (const key of [...navItems.keys()]) if (key.startsWith('plugin:')) navItems.delete(key);
    pluginNav.replaceChildren(...list.map((tab) => {
      const item = el('button', { class: 'nav-item', attrs: { 'data-plugin': tab.plugin }, on: { click: () => router.navigate({ name: 'plugin', id: tab.key }) } }, [tab.iconNode(), el('span', { text: tab.title })]);
      navItems.set(`plugin:${tab.key}`, item);
      return item;
    }));
    const route = router.current();
    if (route?.name === 'plugin') navItems.get(`plugin:${route.id}`)?.classList.add('is-active');
  };
  fillPluginNav(pluginTabs());
  keepUntilLogout(onPluginTabs(fillPluginNav));

  let searchTimer = null;
  const input = el('input', { attrs: { type: 'search', placeholder: 'Rechercher', 'aria-label': 'Rechercher', spellcheck: 'false', autocomplete: 'off' } });
  input.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      const query = input.value.trim();
      router.navigate(query ? { name: 'search', query } : { name: 'home' });
    }, SEARCH_DEBOUNCE_MS);
  });

  const playlists = el('div', { class: 'playlists' });
  const create = el('button', {
    class: 'label-action',
    attrs: { type: 'button', title: NEW_LABEL, 'aria-label': NEW_LABEL, 'aria-haspopup': 'menu' },
    on: { click: () => router.menus.openCreate(create) },
  }, [icon('plus', 15)]);
  const brand = el('button', { class: 'brand', attrs: { type: 'button', 'aria-label': 'SpotiRust, retour à l’accueil' }, on: { click: () => router.navigate(HOME_ROUTE) } }, [
    logo(BRAND_LOGO),
    el('span', {}, [document.createTextNode('Spoti'), el('b', { text: 'Rust' })]),
  ]);
  const sidebar = el('aside', { class: 'sidebar' }, [
    brand,
    el('div', { class: 'search' }, [icon('search', 16), input]),
    // La navigation défile avec les playlists : seuls le logo et la recherche restent en place.
    el('div', { class: 'sidebar-scroll' }, [
      nav,
      pluginNav,
      el('div', { class: 'label has-action' }, [el('span', { text: 'Bibliothèque' }), create]),
      playlists,
    ]),
  ]);

  sidePanel = createSidePanel({ router, toast });
  initToast();
  initHaptics();
  initUpdates();
  initListenbrainz().catch(report);
  loadSmart().then(scheduleSmartSync, report);
  scheduleMixes();
  initRoulette();
  initSmartShuffle();
  initAccountSync();
  player.onLicenseRefused(({ missing }) => {
    if (sbmExpired()) toast(PLAYER_MESSAGES.backup_expired);
    else toast(missing ? PLAYER_MESSAGES.backup_missing : PLAYER_MESSAGES.license_refused);
  });
  initOutputPause();
  initMediaPause();
  initCaptureAccess();
  initCoverTheme();
  initOutputEq();
  initPlugins();
  const effects = createEffectsButton({ onOpenSettings: () => router.navigate({ name: 'settings', tab: 'sound', page: EFFECTS_PAGE }) });
  shell = el('div', { class: 'shell' }, [sidebar, accountButton(router), main, sidePanel.node, sidePanel.handle, buildPlayerBar(router, [pluginSlot(router), createJamButton(), effects, ...sidePanel.buttons], { onOpenNow: sidePanel.showNow })]);
  app.append(titlebar(), el('div', { class: 'history' }, [goBack, goForward]), shell);
  markSlots(shell);

  watchShortcuts(router, input);
  initDesk(Object.fromEntries(['toggle', 'next', 'previous', 'volumeUp', 'volumeDown', 'like'].map((id) => [id, () => SHORTCUT_ACTIONS[id]({ router, input })])));

  player.start();
  app.append(showBoot());
  router.navigate(readLastRoute());
  // La playlist d'où vient le titre en cours reste repérable dans la liste, même depuis une autre page.
  let playingKey = null;
  const markPlaying = () => {
    for (const [name, item] of navItems) item.classList.toggle('is-playing', name === playingKey);
  };
  keepUntilLogout(player.subscribe((state) => {
    const key = state.track ? contextKey(state.context?.uri) : null;
    if (key === playingKey) return;
    playingKey = key;
    markPlaying();
  }));
  fillPlaylists(playlists, router, navItems).then(markPlaying, report);
}

function render(loggedIn) {
  if (loggedIn && shell) return;
  if (loggedIn) {
    renderShell();
  } else {
    player.stop();
    shortcuts?.abort();
    shortcuts = null;
    sidePanel?.dispose();
    sidePanel = null;
    for (const stop of shellListeners.splice(0)) stop();
    clearLibrary();
    renderLogin();
  }
  log(`interface : ${loggedIn ? 'connecté' : 'déconnecté'}`);
}

if (IS_WINDOWS) initWindowFrame();
on('auth', ({ loggedIn }) => render(loggedIn));
request('auth_state').then(({ loggedIn }) => render(loggedIn));

let idleTimer = null;
document.addEventListener('visibilitychange', () => {
  clearTimeout(idleTimer);
  if (!document.hidden) return;
  idleTimer = setTimeout(async () => {
    const [{ dropThumbCaches }, { dropLyricsCache }] = await Promise.all([import('./thumb-fx.js'), import('./lyrics.js')]);
    dropThumbCaches();
    dropLyricsCache();
    send('idle');
  }, IDLE_AFTER_MS);
});


// Relevé de ce que la page garde en vie : il dit, sur plusieurs heures, ce qui fait grossir la mémoire.
const MEMORY_REPORT_MS = 10 * 60 * 1000;
setInterval(() => {
  const all = document.getElementsByTagName('*').length;
  const images = document.images.length;
  const canvases = document.getElementsByTagName('canvas').length;
  log(`mémoire : ${all} nœuds, ${images} images, ${canvases} toiles, ${document.getAnimations().length} animations`);
}, MEMORY_REPORT_MS);
