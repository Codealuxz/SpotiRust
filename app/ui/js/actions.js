import { get, post, put, del } from './api.js';
import { log } from './bridge.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import * as player from './player.js';
import { openMenu, closeMenus, isMenuAnchoredTo, notify, notifyUndo, openDialog } from './menu.js';
import {
  loadPlaylists, loadEditablePlaylists, isLibraryPlaylist, isSidebarPinned, toggleSidebarPin, knownPlaylist, isOwnPlaylist,
  rememberPlaylist, forgetPlaylist, patchPlaylist, readFolders, folderOf, createFolder, renameFolder, deleteFolder, moveToFolder, unpinPlaylist, writeThumbStyle, LIKED_ID,
} from './library.js';
import { pickThumbStyle } from './thumb-picker.js';
import { playlistCover, coverUpload } from './thumbs.js';
import { radioFor } from './recommend.js';

const STATUS_NETWORK = 0;
const STATUS_BAD_REQUEST = 400;
const STATUS_UNAUTHORIZED = 401;
const STATUS_FORBIDDEN = 403;
const STATUS_NOT_FOUND = 404;

const OPEN_URL = 'https://open.spotify.com';
const SPOTIFY_ID = '[0-9A-Za-z]{22}';
const ID_PATTERN = new RegExp(`^${SPOTIFY_ID}$`);
const TRACK_URI_PATTERN = new RegExp(`^spotify:track:(${SPOTIFY_ID})$`);

const PATH_LIBRARY = '/v1/me/library';
const PATH_LIBRARY_CONTAINS = '/v1/me/library/contains';
const PATH_QUEUE = '/v1/me/player/queue';
const PATH_CREATE_PLAYLIST = '/v1/me/playlists';
const CONTAINS_MAX = 40;
const PLAYLIST_PAGE = 50;
const ADD_BATCH = 100;
const QUEUE_BULK_MAX = 50;
const QUEUE_GAP_MS = 120;
const COPY_MAX = 1000;
const DUPLICATE_SCAN_MAX = 500;
const RADIO_LOADING = 'Radio en préparation…';
const RADIO_ERROR = 'Impossible de lancer la radio de ce titre.';
const DUPLICATE_FIELDS = 'total,items(item(uri),track(uri))';
const SOURCE_FIELDS = 'total,next,items(item(uri,is_playable),track(uri,is_playable))';
const KEYBOARD_MENU_INSET = 16;
const MAX_PLAYLIST_NAME = 100;
const MAX_PLAYLIST_DESCRIPTION = 300;
const MAX_FOLDER_NAME = 80;

const MENU_LABELS = {
  track: 'Actions du titre',
  playlist: 'Actions de la playlist',
  album: 'Actions de l’album',
  artist: 'Actions de l’artiste',
  folder: 'Actions du dossier',
  create: 'Créer',
};
const SAVE_PANEL_LABEL = 'Enregistrer le titre';
const SAVE_LABEL = 'Ajouter aux Titres likés';
const SAVED_LABEL = 'Enregistré dans Titres likés : ajouter à une playlist ou retirer';
const LIBRARY_ADD_LABEL = 'Ajouter à la bibliothèque';
const LIBRARY_REMOVE_LABEL = 'Supprimer de la bibliothèque';
const LIKED_NAME = 'Titres likés';
const LIKE_LABEL = 'Enregistrer dans Titres likés';
const UNLIKE_LABEL = 'Retirer des Titres likés';
const UNNAMED_PLAYLIST = 'Playlist sans nom';
const NEW_PLAYLIST = 'Nouvelle playlist';
const NEW_FOLDER = 'Nouveau dossier';
const NO_EDITABLE_PLAYLIST = 'Aucune playlist modifiable';
const PLAYLISTS_UNAVAILABLE = 'Playlists indisponibles pour le moment';

const NETWORK_ERROR = 'Connexion à Spotify impossible. Vérifie le réseau puis réessaie.';
const QUEUE_ERROR = 'Impossible d’ajouter à la file d’attente.';
const QUEUE_NO_DEVICE = 'Aucune lecture en cours : lance un titre avant d’ajouter à la file d’attente.';
const QUEUE_FORBIDDEN = 'Spotify refuse l’ajout à la file d’attente (compte Premium requis).';
const LIKED_ERROR = 'Impossible de mettre à jour les Titres likés.';
const LIBRARY_ERROR = 'Impossible de mettre à jour la bibliothèque.';
const PLAYLIST_ERROR = 'Impossible d’ajouter à la playlist.';
const PLAYLIST_FORBIDDEN = 'Spotify refuse la modification de cette playlist. Si ça concerne toutes tes playlists, déconnecte-toi puis reconnecte-toi pour accorder ce droit à l’app.';
const SOURCE_ERROR = 'Impossible de lire les titres à ajouter.';
const SOURCE_FORBIDDEN = 'Spotify ne laisse pas l’app lire le contenu de cette playlist.';
const SOURCE_EMPTY = 'Aucun titre à ajouter.';
const BULK_BUSY = 'Un ajout est déjà en cours, patiente quelques secondes.';
const CREATE_ERROR = 'Impossible de créer la playlist.';
const EDIT_ERROR = 'Impossible de modifier la playlist.';
const REMOVE_ERROR = 'Impossible de retirer ce titre de la playlist.';
const COPY_ERROR = 'Copie impossible.';

const SEPARATOR = { separator: true };

function createSignal() {
  const listeners = new Set();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(value) {
      for (const listener of listeners) listener(value);
    },
  };
}

const likedChanges = createSignal();
const savedChanges = createSignal();
const queueChanges = createSignal();
const sidebarPinChanges = createSignal();

export const onLikedChange = likedChanges.subscribe;
export const onQueueChange = queueChanges.subscribe;
export const onSidebarPinsChange = sidebarPinChanges.subscribe;

const statusOf = (error) => error.status ?? error.name;
const playlistLabel = (playlist) => playlist.name || UNNAMED_PLAYLIST;
const quoted = (name) => `« ${name} »`;
const countTitles = (count) => `${count} titre${count > 1 ? 's' : ''}`;
const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const isTrackUri = (uri) => TRACK_URI_PATTERN.test(uri ?? '');

function explain(error, byStatus, fallback) {
  if (error.status === STATUS_NETWORK) return NETWORK_ERROR;
  return byStatus[error.status] ?? fallback;
}

function entityId(entity) {
  const id = entity?.id ?? entity?.uri?.split(':')[2];
  return typeof id === 'string' && ID_PATTERN.test(id) ? id : null;
}

// Les titres viennent de l'API Web (id, album.id) ou du lecteur (URI seulement) : un fichier local n'a ni l'un ni l'autre.
function describeTrack(track) {
  const id = TRACK_URI_PATTERN.exec(track?.uri ?? '')?.[1] ?? null;
  return {
    id,
    uri: id ? track.uri : null,
    playable: Boolean(id) && track.is_playable !== false,
    albumId: entityId(track?.album),
    artists: (track?.artists ?? []).map((artist) => ({ id: entityId(artist), name: artist.name })).filter((artist) => artist.id),
  };
}

// La doc ne précise pas où placer ces paramètres : URL d'abord, corps JSON en repli sur un 400.
async function sendWithFallback(change, path, query, body) {
  try {
    return await change(path, { query });
  } catch (error) {
    if (error.status !== STATUS_BAD_REQUEST) throw error;
    return change(path, { body });
  }
}

// Titres, albums et playlists passent par la même route de bibliothèque ; seuls les titres comptent comme « likés ».
async function setSaved(uri, saved) {
  await sendWithFallback(saved ? put : del, PATH_LIBRARY, { uris: uri }, { uris: [uri] });
  (isTrackUri(uri) ? likedChanges : savedChanges).emit(isTrackUri(uri) ? { uri, liked: saved } : { uri, saved });
}

// Un appel par lot de 40 URI, la limite de la route.
export async function loadSaved(uris) {
  const unique = [...new Set(uris)];
  const saved = new Map();
  for (let start = 0; start < unique.length; start += CONTAINS_MAX) {
    const chunk = unique.slice(start, start + CONTAINS_MAX);
    const values = await get(PATH_LIBRARY_CONTAINS, { uris: chunk.join(',') });
    chunk.forEach((uri, index) => saved.set(uri, Array.isArray(values) && values[index] === true));
  }
  return saved;
}

export async function isLiked(uri) {
  return (await loadSaved([uri])).get(uri) === true;
}

// Départ sur un titre tiré au sort, puis mode aléatoire : sinon la lecture commence toujours par le premier.
export async function shufflePlay(contextUri, total = null) {
  const offsetIndex = Number.isFinite(total) && total > 1 ? Math.floor(Math.random() * total) : null;
  await player.play({ contextUri, offsetIndex });
  await player.setShuffle(true);
}

function paintSave(button, liked) {
  button.classList.toggle('is-on', liked);
  button.replaceChildren(icon(liked ? 'checkCircle' : 'plusCircle', Number(button.dataset.size)));
  const label = liked ? SAVED_LABEL : SAVE_LABEL;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-haspopup', liked ? 'menu' : 'false');
}

// Ne repeint que sur un vrai changement : l'icône rejouerait son animation à chaque synchronisation.
export function showSaved(button, liked) {
  if (button.classList.contains('is-on') !== liked) paintSave(button, liked);
}

// Spotify accepte les doublons : on relit la playlist avant d'ajouter. Au-delà de la borne, ou si la lecture échoue, l'ajout se fait sans vérification.
async function playlistContains(playlistId, uri) {
  const page = (offset) => get(`/v1/playlists/${playlistId}/items`, { limit: PLAYLIST_PAGE, offset, fields: DUPLICATE_FIELDS });
  const holds = (data) => (data?.items ?? []).some((entry) => (entry?.item ?? entry?.track)?.uri === uri);
  try {
    const first = await page(0);
    if (holds(first)) return true;
    const total = Number.isFinite(first?.total) ? first.total : 0;
    if (total > DUPLICATE_SCAN_MAX) {
      log('doublon non vérifié : playlist trop longue');
      return false;
    }
    const offsets = [];
    for (let offset = PLAYLIST_PAGE; offset < total; offset += PLAYLIST_PAGE) offsets.push(offset);
    return (await Promise.all(offsets.map(page))).some(holds);
  } catch (error) {
    log(`doublon non vérifié : ${statusOf(error)}`);
    return false;
  }
}

// Titres lisibles d'une playlist ou d'un album, page après page, jusqu'à « max ».
async function collectUris(kind, id, max) {
  const load = kind === 'album'
    ? (offset) => get(`/v1/albums/${id}/tracks`, { limit: PLAYLIST_PAGE, offset })
    : (offset) => get(`/v1/playlists/${id}/items`, { limit: PLAYLIST_PAGE, offset, fields: SOURCE_FIELDS });
  const uris = [];
  let more = true;
  for (let offset = 0; more && uris.length < max; offset += PLAYLIST_PAGE) {
    const page = await load(offset);
    const items = page?.items ?? [];
    for (const entry of items) {
      const item = kind === 'album' ? entry : entry?.item ?? entry?.track;
      if (isTrackUri(item?.uri) && item.is_playable !== false) uris.push(item.uri);
    }
    more = Boolean(page?.next) && items.length > 0;
  }
  return { uris: uris.slice(0, max), truncated: more || uris.length > max };
}

// Repli pour un presse-papiers refusé : copie d'une sélection, puis le focus revient où il était.
function copyFromSelection(text) {
  const focused = document.activeElement;
  const field = el('textarea', { class: 'menu-clipboard', attrs: { readonly: true, tabindex: '-1', 'aria-hidden': 'true' } });
  field.value = text;
  document.body.append(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  return copied;
}

export async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch (error) {
    log(`presse-papiers : API refusée (${error.name})`);
  }
  if (!copyFromSelection(text)) throw new Error('copie refusée');
}

function askPlaylistDetails(title, confirmLabel, { name, description }) {
  return openDialog({
    title,
    confirmLabel,
    fields: [
      { name: 'name', label: 'Nom', value: name, maxLength: MAX_PLAYLIST_NAME, required: true },
      { name: 'description', label: 'Description (facultative)', value: description, maxLength: MAX_PLAYLIST_DESCRIPTION, multiline: true },
    ],
  });
}

const askFolderName = (title, confirmLabel, name) => openDialog({
  title,
  confirmLabel,
  fields: [{ name: 'name', label: 'Nom du dossier', value: name, maxLength: MAX_FOLDER_NAME, required: true }],
});

function createActions({ navigate, toast, currentRoute, reload, playLiked }) {
  const adding = new Set();
  let bulkRunning = false;

  let radioLoading = false;

  function fail(action, error, message) {
    log(`${action} en échec : ${statusOf(error)}`);
    toast(message);
  }

  const report = (error) => toast(error.message ?? String(error));

  // Un seul ajout en nombre à la fois : deux boucles en parallèle doubleraient la cadence des appels.
  async function bulk(run) {
    if (bulkRunning) {
      toast(BULK_BUSY);
      return;
    }
    bulkRunning = true;
    try {
      await run();
    } finally {
      bulkRunning = false;
    }
  }

  async function readSource(kind, id, max) {
    try {
      const source = await collectUris(kind, id, max);
      if (source.uris.length === 0) toast(SOURCE_EMPTY);
      return source.uris.length ? source : null;
    } catch (error) {
      fail('lecture des titres à ajouter', error, explain(error, { [STATUS_FORBIDDEN]: SOURCE_FORBIDDEN, [STATUS_NOT_FOUND]: SOURCE_FORBIDDEN }, SOURCE_ERROR));
      return null;
    }
  }

  // S'arrête au premier refus : inutile d'insister auprès de l'API quand la file n'accepte plus rien.
  async function enqueueEach(uris) {
    let added = 0;
    try {
      for (const uri of uris) {
        await sendWithFallback(post, PATH_QUEUE, { uri }, { uri });
        added += 1;
        await pause(QUEUE_GAP_MS);
      }
    } catch (error) {
      if (added === 0) throw error;
      log(`ajout à la file interrompu : ${statusOf(error)}`);
      toast(`File d’attente : ${added} sur ${uris.length} titres ajoutés, Spotify a refusé la suite.`);
      return null;
    }
    return added;
  }

  const actions = {
    navigate,
    play: (contextUri) => player.play({ contextUri }).catch(report),
    shuffle: (contextUri, total) => shufflePlay(contextUri, total).catch(report),
    playLiked: (shuffle) => playLiked(shuffle).catch(report),

    async startRadio(track) {
      if (radioLoading) return;
      radioLoading = true;
      notify(RADIO_LOADING);
      try {
        const uris = await radioFor(track);
        await player.play({ uris });
        notify(`Radio lancée : ${uris.length} titres`);
        actions.navigate({ name: 'radio' });
        queueChanges.emit();
      } catch (error) {
        fail('radio', error, RADIO_ERROR);
      } finally {
        radioLoading = false;
      }
    },

    async enqueue(uri) {
      try {
        await sendWithFallback(post, PATH_QUEUE, { uri }, { uri });
        notify('Ajouté à la file d’attente');
        queueChanges.emit();
      } catch (error) {
        fail('ajout à la file', error, explain(error, { [STATUS_NOT_FOUND]: QUEUE_NO_DEVICE, [STATUS_FORBIDDEN]: QUEUE_FORBIDDEN }, QUEUE_ERROR));
      }
    },

    enqueueAll: (kind, id) => bulk(async () => {
      const source = await readSource(kind, id, QUEUE_BULK_MAX);
      if (!source) return;
      notify(`Ajout de ${countTitles(source.uris.length)} à la file d’attente…`);
      try {
        const added = await enqueueEach(source.uris);
        if (added !== null) notify(source.truncated ? `${added} premiers titres ajoutés à la file (plafond par ajout)` : `${countTitles(added)} dans la file d’attente`);
      } catch (error) {
        fail('ajout à la file', error, explain(error, { [STATUS_NOT_FOUND]: QUEUE_NO_DEVICE, [STATUS_FORBIDDEN]: QUEUE_FORBIDDEN }, QUEUE_ERROR));
      }
      queueChanges.emit();
    }),

    async changeLiked(uri, liked) {
      try {
        await setSaved(uri, liked);
        if (liked) notify(`Ajouté aux ${LIKED_NAME}`);
        else notifyUndo(`Retiré des ${LIKED_NAME}`, () => actions.changeLiked(uri, true));
      } catch (error) {
        fail('mise à jour des likes', error, explain(error, {}, LIKED_ERROR));
      }
    },

    async toggleLiked(track) {
      const { uri } = describeTrack(track);
      if (!uri) return;
      try {
        await actions.changeLiked(uri, !(await isLiked(uri)));
      } catch (error) {
        fail('lecture du like', error, explain(error, {}, LIKED_ERROR));
      }
    },

    // Renvoie true si le changement a eu lieu. Supprimer une playlist à soi demande une confirmation.
    async changeSaved(kind, entity, saved) {
      const id = entityId(entity);
      const known = kind === 'playlist' ? knownPlaylist(id) ?? entity : entity;
      if (kind === 'playlist' && !saved && isOwnPlaylist(known)) {
        const confirmed = await openDialog({
          title: `Supprimer ${quoted(playlistLabel(known))} ?`,
          message: 'Tu es propriétaire de cette playlist : elle disparaîtra de ta bibliothèque.',
          confirmLabel: 'Supprimer',
          danger: true,
        });
        if (!confirmed) return false;
      }
      try {
        await setSaved(`spotify:${kind}:${id}`, saved);
      } catch (error) {
        fail('mise à jour de la bibliothèque', error, explain(error, {}, LIBRARY_ERROR));
        return false;
      }
      if (kind === 'playlist' && saved) rememberPlaylist(known);
      if (kind === 'playlist' && !saved) forgetPlaylist(id);
      notify(saved ? 'Ajouté à la bibliothèque' : 'Retiré de la bibliothèque');
      return true;
    },

    // Renvoie true si le titre est dans la playlist à la fin de l'appel.
    async addToPlaylist(playlist, uri) {
      const key = `${playlist.id} ${uri}`;
      if (adding.has(key)) return false;
      adding.add(key);
      try {
        if (await playlistContains(playlist.id, uri)) {
          notify(`Déjà dans ${quoted(playlistLabel(playlist))}`);
          return true;
        }
        await post(`/v1/playlists/${playlist.id}/items`, { body: { uris: [uri] } });
        notify(`Ajouté à ${quoted(playlistLabel(playlist))}`);
        return true;
      } catch (error) {
        fail('ajout à une playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, PLAYLIST_ERROR));
        return false;
      } finally {
        adding.delete(key);
      }
    },

    copyAll: (kind, id, target) => bulk(async () => {
      const source = await readSource(kind, id, COPY_MAX);
      if (!source) return;
      try {
        for (let start = 0; start < source.uris.length; start += ADD_BATCH) {
          await post(`/v1/playlists/${target.id}/items`, { body: { uris: source.uris.slice(start, start + ADD_BATCH) } });
        }
        const count = countTitles(source.uris.length);
        notify(source.truncated ? `${count} ajoutés à ${quoted(playlistLabel(target))} (plafond)` : `${count} ajoutés à ${quoted(playlistLabel(target))}`);
      } catch (error) {
        fail('copie vers une playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, PLAYLIST_ERROR));
      }
    }),

    // « fill » reçoit la playlist créée pour y verser des titres ; sans lui, la playlist vide est ouverte.
    async createPlaylist(fill = null) {
      const details = await askPlaylistDetails(NEW_PLAYLIST, 'Créer', { name: NEW_PLAYLIST, description: '' });
      if (!details) return;
      let playlist;
      try {
        const body = { name: details.name, public: false };
        if (details.description) body.description = details.description;
        playlist = await post(PATH_CREATE_PLAYLIST, { body });
      } catch (error) {
        fail('création de playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, CREATE_ERROR));
        return;
      }
      if (!entityId(playlist)) {
        fail('création de playlist', new Error('réponse sans identifiant'), CREATE_ERROR);
        return;
      }
      rememberPlaylist(playlist);
      if (fill) {
        await fill(playlist);
        return;
      }
      notify('Playlist créée');
      navigate({ name: 'playlist', id: playlist.id });
    },

    async editPlaylist(playlist) {
      const details = await askPlaylistDetails('Modifier la playlist', 'Enregistrer', { name: playlist.name ?? '', description: playlist.description ?? '' });
      if (!details) return;
      try {
        // Une description vide est refusée par Spotify : elle n'est envoyée que remplie.
        const body = details.description ? details : { name: details.name };
        await put(`/v1/playlists/${playlist.id}`, { body });
        patchPlaylist(playlist.id, body);
        notify('Playlist mise à jour');
        const route = currentRoute();
        if (route?.name === 'playlist' && route.id === playlist.id) reload();
      } catch (error) {
        fail('modification de playlist', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, EDIT_ERROR));
      }
    },

    async removeFromPlaylist(playlistId, uri, onRemoved) {
      try {
        await del(`/v1/playlists/${playlistId}/items`, { body: { items: [{ uri }] } });
        onRemoved(uri);
        notify('Retiré de la playlist');
      } catch (error) {
        fail('retrait d’un titre', error, explain(error, { [STATUS_FORBIDDEN]: PLAYLIST_FORBIDDEN }, REMOVE_ERROR));
      }
    },

    async copyText(text, done) {
      try {
        await writeClipboard(text);
        notify(done);
      } catch (error) {
        fail('copie', error, COPY_ERROR);
      }
    },

    togglePin(id) {
      try {
        const pinned = toggleSidebarPin(id);
        sidebarPinChanges.emit();
        notify(pinned ? 'Épinglée en haut de la liste' : 'Désépinglée');
      } catch (error) {
        report(error);
      }
    },

    // Les vignettes déjà affichées dans la vue ne se redessinent pas seules : la vue est rechargée, la barre latérale suit le signal de la bibliothèque.
    async changeThumb(playlist) {
      const canUpload = isOwnPlaylist(playlist) || isOwnPlaylist(knownPlaylist(playlist.id));
      const choice = await pickThumbStyle(playlist, { canUpload });
      if (!choice) return;
      const { pref, upload } = choice;
      try {
        writeThumbStyle(playlist.id, pref.style === 'original' && pref.base !== 'noise' ? null : pref);
        notify('Miniature mise à jour');
        reload();
      } catch (error) {
        report(error);
        return;
      }
      log(`miniature : envoi sur Spotify ${upload ? 'demandé' : canUpload ? 'décoché' : 'impossible, playlist d’un autre compte'}`);
      if (!upload) return;
      try {
        await put(`/v1/playlists/${playlist.id}/images`, { body: await coverUpload(playlist, pref) });
        notify('Pochette envoyée sur Spotify');
        log('miniature : pochette acceptée par Spotify');
      } catch (error) {
        log(`miniature : envoi refusé (${error.status ?? error.name} ${error.message})`);
        // Une session ouverte avant l'ajout de cette autorisation ne peut pas envoyer d'image.
        if (error.status === STATUS_FORBIDDEN || error.status === STATUS_UNAUTHORIZED) notify('Spotify refuse l’envoi : déconnecte-toi puis reconnecte-toi pour autoriser les pochettes.');
        else report(error);
      }
    },

    // Retire une playlist Spotify épinglée ; l'accueil, qui les affiche aussi, est rechargé s'il est ouvert.
    unpin(id) {
      unpinPlaylist(id);
      notify('Playlist retirée');
      if (currentRoute()?.name === 'home') reload();
    },

    // Les erreurs des dossiers sont déjà rédigées pour l'utilisateur.
    moveTo(itemId, folder) {
      try {
        moveToFolder(itemId, folder?.id ?? null);
        notify(folder ? `Rangée dans ${quoted(folder.name)}` : 'Sortie du dossier');
      } catch (error) {
        report(error);
      }
    },

    async newFolder(itemId = null) {
      const values = await askFolderName(NEW_FOLDER, 'Créer', NEW_FOLDER);
      if (!values) return;
      try {
        const folder = createFolder(values.name);
        if (itemId) moveToFolder(itemId, folder.id);
        notify(itemId ? `Rangée dans ${quoted(folder.name)}` : 'Dossier créé');
      } catch (error) {
        report(error);
      }
    },

    async renameFolder(folder) {
      const values = await askFolderName('Renommer le dossier', 'Renommer', folder.name);
      if (!values) return;
      try {
        renameFolder(folder.id, values.name);
      } catch (error) {
        report(error);
      }
    },

    removeFolder(folder) {
      try {
        deleteFolder(folder.id);
        notify('Dossier supprimé, ses playlists restent dans la liste');
      } catch (error) {
        report(error);
      }
    },
  };
  return actions;
}

async function editableTargets(toItem, exceptId = null) {
  let playlists;
  try {
    playlists = (await loadEditablePlaylists()).filter((playlist) => playlist.id !== exceptId);
  } catch (error) {
    log(`playlists modifiables indisponibles : ${statusOf(error)}`);
    return [{ label: PLAYLISTS_UNAVAILABLE, disabled: true }];
  }
  return playlists.length ? playlists.map(toItem) : [{ label: NO_EDITABLE_PLAYLIST, disabled: true }];
}

// Sous-menu d'ajout : « Nouvelle playlist » en tête, puis les playlists modifiables.
function addItem(label, { fill, toItem, exceptId = null, disabled = false }, actions) {
  const item = { label, icon: 'playlistAdd', shortcut: 'P', disabled };
  if (!disabled) {
    item.children = async () => [
      { label: NEW_PLAYLIST, icon: 'plus', onSelect: () => actions.createPlaylist(fill) },
      SEPARATOR,
      ...await editableTargets(toItem, exceptId),
    ];
  }
  return item;
}

// Entrée dont l'état vient de la bibliothèque : grisée le temps de la réponse.
function savedItem(uri, labels, change) {
  const resolved = (saved) => ({
    label: saved ? labels.remove : labels.add,
    icon: saved ? 'checkCircle' : 'plusCircle',
    disabled: false,
    onSelect: () => change(!saved),
  });
  const item = { label: labels.add, icon: 'plusCircle', shortcut: 'L', disabled: true };
  if (uri) {
    item.refresh = () => isLiked(uri).then(resolved, (error) => {
      log(`état de la bibliothèque indisponible : ${statusOf(error)}`);
      return resolved(false);
    });
  }
  return item;
}

function artistItem(artists, actions) {
  const open = (artist) => () => actions.navigate({ name: 'artist', id: artist.id });
  const item = { label: 'Aller à l’artiste', icon: 'user', disabled: artists.length === 0 };
  if (artists.length === 1) item.onSelect = open(artists[0]);
  if (artists.length > 1) item.children = artists.map((artist) => ({ label: artist.name, icon: 'user', onSelect: open(artist) }));
  return item;
}

function shareItem(kind, id, actions) {
  if (!id) return { label: 'Partager', icon: 'share', shortcut: 'S', disabled: true };
  return {
    label: 'Partager',
    icon: 'share',
    shortcut: 'S',
    children: [
      { label: 'Copier le lien', icon: 'link', onSelect: () => actions.copyText(`${OPEN_URL}/${kind}/${id}`, 'Lien copié') },
      { label: 'Copier l’URI Spotify', icon: 'copy', onSelect: () => actions.copyText(`spotify:${kind}:${id}`, 'URI Spotify copié') },
    ],
  };
}

const MENU_THUMB = 24;
const thumbOf = (playlist) => () => playlistCover(playlist, MENU_THUMB, 'cover menu-thumb');

// « context » décrit la playlist ouverte quand elle est modifiable : { playlistId, onRemoved }.
function trackItems(track, actions, context) {
  const { id, uri, playable, albumId, artists } = describeTrack(track);
  return [
    { label: 'Ajouter à la file d’attente', icon: 'queueAdd', shortcut: 'Q', disabled: !playable, onSelect: () => actions.enqueue(uri) },
    addItem('Ajouter à une playlist', {
      disabled: !uri,
      exceptId: context?.playlistId,
      fill: (playlist) => actions.addToPlaylist(playlist, uri),
      toItem: (playlist) => ({ label: playlistLabel(playlist), thumb: thumbOf(playlist), onSelect: () => actions.addToPlaylist(playlist, uri) }),
    }, actions),
    savedItem(uri, { add: LIKE_LABEL, remove: UNLIKE_LABEL }, (liked) => actions.changeLiked(uri, liked)),
    ...(context && uri ? [{ label: 'Retirer de cette playlist', icon: 'trash', onSelect: () => actions.removeFromPlaylist(context.playlistId, uri, context.onRemoved) }] : []),
    SEPARATOR,
    artistItem(artists, actions),
    { label: 'Aller à l’album', icon: 'disc', disabled: !albumId, onSelect: () => actions.navigate({ name: 'album', id: albumId }) },
    { label: 'Aller à la radio', icon: 'radio', disabled: !playable, onSelect: () => actions.startRadio(track) },
    SEPARATOR,
    shareItem('track', id, actions),
  ];
}

function pinItem(id, actions) {
  const pinned = isSidebarPinned(id);
  return { label: pinned ? 'Désépingler' : 'Épingler', icon: pinned ? 'pinFilled' : 'pin', onSelect: () => actions.togglePin(id) };
}

const thumbItem = (playlist, actions) => ({ label: 'Changer la miniature…', icon: 'image', onSelect: () => actions.changeThumb(playlist) });

function folderItem(itemId, actions) {
  const current = folderOf(itemId);
  const folders = readFolders().map((folder) => ({
    label: folder.name,
    icon: 'folder',
    checked: folder.id === current?.id,
    onSelect: () => actions.moveTo(itemId, folder),
  }));
  return {
    label: 'Déplacer vers le dossier',
    icon: 'folder',
    children: [
      ...folders,
      ...(folders.length ? [SEPARATOR] : []),
      ...(current ? [{ label: 'Retirer du dossier', icon: 'close', onSelect: () => actions.moveTo(itemId, null) }] : []),
      { label: `${NEW_FOLDER}…`, icon: 'plus', onSelect: () => actions.newFolder(itemId) },
    ],
  };
}

function libraryItem(playlist, inLibrary, actions) {
  if (!inLibrary) return { label: LIBRARY_ADD_LABEL, icon: 'plusCircle', shortcut: 'L', onSelect: () => actions.changeSaved('playlist', playlist, true) };
  return { label: LIBRARY_REMOVE_LABEL, icon: isOwnPlaylist(playlist) ? 'trash' : 'checkCircle', shortcut: 'L', onSelect: () => actions.changeSaved('playlist', playlist, false) };
}

function playlistItems(entity, actions) {
  const id = entityId(entity);
  if (!id) return null;
  const playlist = knownPlaylist(id) ?? entity;
  const uri = `spotify:playlist:${id}`;
  const total = playlist.items?.total ?? playlist.tracks?.total ?? null;
  const inLibrary = isLibraryPlaylist(id);
  return [
    { label: 'Lire', icon: 'play', onSelect: () => actions.play(uri) },
    { label: 'Lecture aléatoire', icon: 'shuffle', onSelect: () => actions.shuffle(uri, total) },
    SEPARATOR,
    { label: 'Ajouter à la file d’attente', icon: 'queueAdd', shortcut: 'Q', onSelect: () => actions.enqueueAll('playlist', id) },
    addItem('Ajouter à une autre playlist', {
      exceptId: id,
      fill: (target) => actions.copyAll('playlist', id, target),
      toItem: (target) => ({ label: playlistLabel(target), thumb: thumbOf(target), onSelect: () => actions.copyAll('playlist', id, target) }),
    }, actions),
    SEPARATOR,
    ...(isOwnPlaylist(playlist) ? [{ label: 'Modifier les détails', icon: 'edit', onSelect: () => actions.editPlaylist(playlist) }] : []),
    thumbItem({ id, name: playlist.name, images: playlist.images }, actions),
    libraryItem(playlist, inLibrary, actions),
    // Seules les playlists de la bibliothèque figurent dans la barre latérale : épingler ou ranger les autres n'aurait aucun effet visible.
    ...(inLibrary ? [pinItem(id, actions), folderItem(id, actions)] : []),
    SEPARATOR,
    shareItem('playlist', id, actions),
  ];
}

// Playlist générée par Spotify, épinglée dans la barre latérale : l'API n'en laisse lire ni le détail ni le contenu.
function pinnedItems(pin, actions) {
  const id = entityId(pin);
  if (!id) return null;
  const uri = `spotify:playlist:${id}`;
  return [
    { label: 'Lire', icon: 'play', onSelect: () => actions.play(uri) },
    { label: 'Lecture aléatoire', icon: 'shuffle', onSelect: () => actions.shuffle(uri, null) },
    SEPARATOR,
    thumbItem({ id, name: pin.name, images: pin.images }, actions),
    { label: 'Retirer', icon: 'close', onSelect: () => actions.unpin(id) },
    shareItem('playlist', id, actions),
  ];
}

const likedListItems = (actions) => [
  { label: 'Lire', icon: 'play', onSelect: () => actions.playLiked(false) },
  { label: 'Lecture aléatoire', icon: 'shuffle', onSelect: () => actions.playLiked(true) },
  SEPARATOR,
  pinItem(LIKED_ID, actions),
  folderItem(LIKED_ID, actions),
  thumbItem({ id: LIKED_ID, name: LIKED_NAME, images: null }, actions),
];

function albumItems(album, actions) {
  const id = entityId(album);
  if (!id) return null;
  const uri = `spotify:album:${id}`;
  const artists = (album.artists ?? []).map((artist) => ({ id: entityId(artist), name: artist.name })).filter((artist) => artist.id);
  return [
    { label: 'Lire', icon: 'play', onSelect: () => actions.play(uri) },
    { label: 'Ouvrir', icon: 'disc', onSelect: () => actions.navigate({ name: 'album', id }) },
    SEPARATOR,
    { label: 'Ajouter à la file d’attente', icon: 'queueAdd', shortcut: 'Q', onSelect: () => actions.enqueueAll('album', id) },
    addItem('Ajouter à une playlist', {
      fill: (target) => actions.copyAll('album', id, target),
      toItem: (target) => ({ label: playlistLabel(target), thumb: thumbOf(target), onSelect: () => actions.copyAll('album', id, target) }),
    }, actions),
    savedItem(uri, { add: LIBRARY_ADD_LABEL, remove: LIBRARY_REMOVE_LABEL }, (saved) => actions.changeSaved('album', album, saved)),
    SEPARATOR,
    artistItem(artists, actions),
    shareItem('album', id, actions),
  ];
}

function artistItems(artist, actions) {
  const id = entityId(artist);
  if (!id) return null;
  return [
    { label: 'Lire', icon: 'play', onSelect: () => actions.play(`spotify:artist:${id}`) },
    { label: 'Ouvrir', icon: 'user', onSelect: () => actions.navigate({ name: 'artist', id }) },
    SEPARATOR,
    shareItem('artist', id, actions),
  ];
}

const folderItems = (folder, actions) => [
  { label: 'Renommer', icon: 'edit', onSelect: () => actions.renameFolder(folder) },
  { label: 'Supprimer le dossier', icon: 'trash', onSelect: () => actions.removeFolder(folder) },
];

const createItems = (actions) => [
  { label: NEW_PLAYLIST, icon: 'playlistAdd', onSelect: () => actions.createPlaylist() },
  { label: NEW_FOLDER, icon: 'folder', onSelect: () => actions.newFolder() },
];

function saveTarget(playlist, uri, actions) {
  let added = false;
  return {
    label: playlistLabel(playlist),
    thumb: thumbOf(playlist),
    checked: false,
    keepOpen: true,
    async onSelect() {
      if (added) {
        notify(`Déjà dans ${quoted(playlistLabel(playlist))}`);
        return null;
      }
      added = await actions.addToPlaylist(playlist, uri);
      return { checked: added };
    },
  };
}

function isMenuKey(event) {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
}

// Le menu natif de WebKit est remplacé sur l'élément, y compris quand il n'y a rien à proposer.
function attach(node, label, getItems) {
  const open = (point) => {
    const items = getItems();
    if (items) openMenu(items, { label, point, origin: node.tabIndex >= 0 ? node : null });
  };
  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    open({ x: event.clientX, y: event.clientY });
  });
  node.addEventListener('keydown', (event) => {
    if (!isMenuKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const box = node.getBoundingClientRect();
    open({ x: box.left + KEYBOARD_MENU_INSET, y: box.bottom - KEYBOARD_MENU_INSET });
  });
}

function toggleAnchored(anchor, label, items) {
  if (isMenuAnchoredTo(anchor)) closeMenus();
  else if (items) openMenu(items, { label, anchor, below: true });
}

export function createMenus(host) {
  const actions = createActions(host);
  let savePanelLoading = false;
  const itemsFor = {
    track: (entity) => trackItems(entity, actions),
    playlist: (entity) => playlistItems(entity, actions),
    album: (entity) => albumItems(entity, actions),
    artist: (entity) => artistItems(entity, actions),
  };

  async function toggleSavePanel(anchor, track) {
    if (isMenuAnchoredTo(anchor)) {
      closeMenus();
      return;
    }
    const { uri } = describeTrack(track);
    if (!uri || savePanelLoading) return;
    savePanelLoading = true;
    const targets = await editableTargets((playlist) => saveTarget(playlist, uri, actions));
    savePanelLoading = false;
    openMenu([
      { heading: 'Enregistré dans' },
      {
        label: LIKED_NAME,
        thumb: thumbOf({ id: LIKED_ID, name: LIKED_NAME }),
        checked: true,
        keepOpen: true,
        // Ce panneau sert à ajouter : recliquer une liste déjà cochée ne retire rien, le cœur du titre s'en charge.
        onSelect: () => {
          notify(`Déjà dans ${quoted(LIKED_NAME)}`);
          return null;
        },
      },
      SEPARATOR,
      { heading: 'Ajouter à une playlist' },
      { label: NEW_PLAYLIST, icon: 'plus', onSelect: () => actions.createPlaylist((playlist) => actions.addToPlaylist(playlist, uri)) },
      ...targets,
    ], { label: SAVE_PANEL_LABEL, anchor });
  }

  async function like(button, uri) {
    button.dataset.busy = 'true';
    showSaved(button, true);
    try {
      await setSaved(uri, true);
    } catch (error) {
      showSaved(button, false);
      log(`like en échec : ${statusOf(error)}`);
      host.toast(explain(error, {}, LIKED_ERROR));
    } finally {
      delete button.dataset.busy;
    }
  }

  // Bouton « + » d'un titre. Premier clic : like. Une fois le titre liké, le bouton ouvre le panneau des playlists.
  // « source » est un titre, ou une fonction qui renvoie le titre du moment (barre de lecture).
  function saveButton(source, { className, size }) {
    const button = el('button', { class: `${className} save-button`, attrs: { type: 'button', 'data-size': size } });
    paintSave(button, false);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const track = typeof source === 'function' ? source() : source;
      const { uri } = describeTrack(track);
      if (!uri || button.dataset.busy) return;
      if (button.classList.contains('is-on')) toggleSavePanel(button, track);
      else like(button, uri);
    });
    return button;
  }

  // Coche « dans la bibliothèque » de l'en-tête d'une playlist ou d'un album.
  function libraryButton(kind, entity, className) {
    const id = entityId(entity);
    const uri = `spotify:${kind}:${id}`;
    const button = el('button', { class: `${className} library-button`, attrs: { type: 'button' } });
    let saved = null;

    function show(value) {
      if (value === saved) return;
      saved = value;
      const label = value ? LIBRARY_REMOVE_LABEL : LIBRARY_ADD_LABEL;
      button.classList.toggle('is-on', value);
      button.replaceChildren(icon(value ? 'checkCircle' : 'plusCircle', 24));
      button.title = label;
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-pressed', String(value));
    }

    show(false);
    button.disabled = true;
    const known = kind === 'playlist' ? loadPlaylists().then(() => isLibraryPlaylist(id)) : isLiked(uri);
    known.then(show, (error) => log(`état de la bibliothèque indisponible : ${statusOf(error)}`)).finally(() => {
      button.disabled = !id;
    });
    button.addEventListener('click', async () => {
      button.disabled = true;
      await actions.changeSaved(kind, entity, !saved);
      button.disabled = false;
    });
    const stop = savedChanges.subscribe((change) => {
      if (!button.isConnected) stop();
      else if (change.uri === uri) show(change.saved);
    });
    return button;
  }

  return {
    track: (node, source, context = null) => attach(node, MENU_LABELS.track, () => {
      const track = typeof source === 'function' ? source() : source;
      return track ? trackItems(track, actions, context) : null;
    }),
    playlist: (node, playlist) => attach(node, MENU_LABELS.playlist, () => itemsFor.playlist(playlist)),
    album: (node, album) => attach(node, MENU_LABELS.album, () => itemsFor.album(album)),
    artist: (node, artist) => attach(node, MENU_LABELS.artist, () => itemsFor.artist(artist)),
    liked: (node) => attach(node, MENU_LABELS.playlist, () => likedListItems(actions)),
    pinned: (node, pin) => attach(node, MENU_LABELS.playlist, () => pinnedItems(pin, actions)),
    folder: (node, folder) => attach(node, MENU_LABELS.folder, () => folderItems(folder, actions)),
    // Menus ouverts par un bouton (« … » d'un en-tête, « + » de la barre latérale) plutôt qu'au clic droit.
    openFor: (anchor, kind, entity) => toggleAnchored(anchor, MENU_LABELS[kind], itemsFor[kind](entity)),
    openCreate: (anchor) => toggleAnchored(anchor, MENU_LABELS.create, createItems(actions)),
    toggleLiked: actions.toggleLiked,
    addToPlaylist: actions.addToPlaylist,
    editPlaylist: actions.editPlaylist,
    saveButton,
    libraryButton,
    toggleSavePanel,
    closeSavePanel(anchor) {
      if (isMenuAnchoredTo(anchor)) closeMenus({ refocus: false });
    },
  };
}
