// Vue set du Mix : le titre en cours, le moment du prochain enchaînement, puis la file avec, entre chaque titre,
// la façon dont le Mix compte les enchaîner. La file se réordonne et se raccourcit comme dans le panneau latéral.
import { get } from './api.js';
import { log } from './bridge.js';
import { el, cover, formatDuration, artistLinks } from './dom.js';
import { icon } from './icons.js';
import * as player from './player.js';
import { onQueueChange } from './actions.js';
import { playQueued } from './sidepanel.js';

const PATH_QUEUE = '/v1/me/player/queue';
const QUEUE_MIN_INTERVAL_MS = 2000;
const QUEUE_SETTLE_MS = 600;
// Spotify ne sait ni retirer ni déplacer un titre : l'ordre voulu est rejoué comme une liste, une fois les gestes finis.
const APPLY_DELAY_MS = 900;
const HOLD_AFTER_MS = 2500;
const DRAG_START_PX = 6;
const SLIDE_MS = 360;
const SLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const COVER_DECK = 132;
const COVER_ROW = 44;
const SKELETON_ROWS = 6;
const MS_PER_MINUTE = 60000;
const STYLE_TEXT = {
  synced: { label: 'Calé', icon: 'mix' },
  clash: { label: 'Cassure', icon: 'shuffle' },
  unknown: { label: 'Fondu libre', icon: 'queue' },
};
const LINK_DETAIL = {
  synced: (ratio) => `tempo ajusté de ${ratio >= 1 ? '+' : '−'}${Math.abs(Math.round((ratio - 1) * 100))} %`,
  clash: () => 'tempos trop éloignés, rythme cassé',
  unknown: () => 'tempo pas encore mesuré',
};
const isTrack = (item) => item?.type === 'track' && typeof item.uri === 'string';
const bpmText = (uri) => {
  const bpm = player.tempoOf(uri);
  return bpm ? `${Math.round(bpm)} BPM` : '— BPM';
};

function statusOf(error) {
  return error?.status ?? error?.message ?? String(error);
}

export function renderSet(view, { head, navigate, menus, toast, isStale, token, onLeave }) {
  const toArtist = (id) => navigate({ name: 'artist', id });
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  head(view, { kind: 'Mix', title: 'Set', meta: ' ' });
  const meta = view.querySelector('.view-meta');

  // Barre : le Mix et la durée de ses enchaînements, les mêmes réglages que dans Réglages > Lecture.
  const mixButton = el('button', { class: 'set-switch', attrs: { type: 'button' }, on: { click: () => player.setMix(!player.getState().mix) } }, [el('span', { class: 'set-switch-dot' }), el('span', { text: 'Mix' })]);
  const lengths = el('div', { class: 'set-lengths', attrs: { role: 'radiogroup', 'aria-label': 'Durée des enchaînements' } }, player.MIX_FADES.map((fade) =>
    el('button', { class: 'set-length', attrs: { type: 'button', role: 'radio', 'data-id': fade.id }, text: fade.label, on: { click: () => player.setMixFade(fade.id) } })));
  view.append(el('div', { class: 'set-bar' }, [mixButton, lengths]));

  const deck = el('section', { class: 'set-deck' });
  const listLabel = el('h2', { class: 'section-title set-title', text: 'À suivre' });
  const list = el('div', { class: 'set-list', attrs: { role: 'list' } });
  const hint = el('p', { class: 'set-hint', text: 'Glisse un titre pour le déplacer. Spotify ne sait pas réordonner sa file : le nouvel ordre est rejoué comme une liste, et la playlist d’origine n’est plus le contexte. Les tempos sont mesurés pendant l’écoute.' });
  view.append(deck, listLabel, list, hint);

  let playing = null;
  let upcoming = [];
  let signature = null;
  let held = false;
  let applyTimer = null;
  let loadToken = 0;
  let lastCall = Number.NEGATIVE_INFINITY;
  let scheduled = null;
  let rows = new Map();
  let keys = [];
  let dragged = false;
  let frame = null;
  let deckKey = null;
  const deckParts = {};

  function paintBar(state) {
    mixButton.classList.toggle('is-on', state.mix);
    mixButton.setAttribute('aria-pressed', String(state.mix));
    const chosen = player.getMixFade();
    for (const button of lengths.children) {
      const on = button.dataset.id === chosen;
      button.classList.toggle('is-on', on);
      button.setAttribute('aria-checked', String(on));
    }
    lengths.classList.toggle('is-off', !state.mix);
  }

  function chip(text, extra = '') {
    return el('span', { class: `set-chip ${extra}`.trim(), text });
  }

  function buildDeck(track) {
    deckParts.bpm = chip(bpmText(track.uri));
    deckParts.countdown = chip('', 'is-accent');
    deckParts.fill = el('i', { class: 'set-progress-fill' });
    deckParts.marker = el('i', { class: 'set-progress-marker', attrs: { title: 'Début de l’enchaînement' } });
    deckParts.time = el('span', { class: 'set-time' });
    deck.replaceChildren(
      cover(track.album?.images, COVER_DECK),
      el('div', { class: 'set-deck-body' }, [
        el('div', { class: 'set-kind', text: 'En cours' }),
        el('div', { class: 'set-deck-name', text: track.name }),
        el('div', { class: 'set-deck-artists' }, artistLinks(track.artists, toArtist)),
        el('div', { class: 'set-chips' }, [deckParts.bpm, deckParts.countdown]),
        el('div', { class: 'set-progress' }, [deckParts.fill, deckParts.marker]),
        deckParts.time,
      ]),
    );
  }

  function paintDeck() {
    const state = player.getState();
    const track = state.track;
    const key = track?.uri ?? '';
    if (key !== deckKey) {
      deckKey = key;
      if (track) buildDeck(track);
      else deck.replaceChildren(el('div', { class: 'set-idle' }, [icon('mix', 34), el('p', { text: 'Rien en lecture. Lance une playlist avec le Mix : le set s’affiche ici.' })]));
    }
    if (!track) return;
    const duration = state.duration || track.duration_ms || 0;
    const position = Math.min(duration, player.currentPosition());
    const ratio = duration ? position / duration : 0;
    deckParts.fill.style.transform = `scaleX(${ratio})`;
    deckParts.time.textContent = `${formatDuration(position)} / ${formatDuration(duration)}`;
    const startAt = state.remote ? null : player.transitionStartMs();
    deckParts.marker.hidden = startAt === null || !duration;
    if (startAt !== null && duration) deckParts.marker.style.left = `${(startAt / duration) * 100}%`;
    let text;
    if (state.remote) text = 'Lecture sur un autre appareil : le Mix ne joue qu’ici';
    else if (!state.mix) text = 'Mix coupé';
    else if (player.mixInProgress() || (startAt !== null && position >= startAt)) text = 'Enchaînement en cours';
    else if (startAt !== null) text = `Enchaînement dans ${formatDuration(startAt - position)}`;
    else text = 'Mix actif';
    if (deckParts.countdown.textContent !== text) deckParts.countdown.textContent = text;
    deckParts.bpm.textContent = bpmText(track.uri);
  }

  // La barre avance à chaque image pendant la lecture, et s'arrête en pause ou hors de la vue.
  function glide() {
    frame = null;
    if (!view.isConnected) return;
    paintDeck();
    if (!player.getState().paused) frame = requestAnimationFrame(glide);
  }

  function link(fromUri, toUri) {
    const { style, ratio } = player.predictTransition(fromUri, toUri);
    const { label, icon: name } = STYLE_TEXT[style];
    return el('div', { class: `set-link is-${style}`, attrs: { 'aria-label': `Enchaînement : ${label}` } }, [
      icon(name, 13),
      el('b', { text: label }),
      el('span', { text: `${LINK_DETAIL[style](ratio)} · ${player.mixLengthLabel()}` }),
    ]);
  }

  function keysOf(tracks) {
    const seen = new Map();
    return tracks.map((track) => {
      const count = seen.get(track.uri) ?? 0;
      seen.set(track.uri, count + 1);
      return `${track.uri} ${count}`;
    });
  }

  function row(track, key) {
    const remove = el('button', { class: 'set-remove', attrs: { type: 'button', title: 'Retirer du set', 'aria-label': `Retirer du set : ${track.name}` }, on: { click: (event) => { event.stopPropagation(); edit(upcoming.filter((_, index) => index !== keys.indexOf(key))); } } }, [icon('close', 14)]);
    const node = el('div', { class: 'set-row', attrs: { role: 'listitem', tabindex: '0' } }, [
      el('span', { class: 'set-index' }),
      cover(track.album?.images, COVER_ROW),
      el('span', { class: 'set-row-text' }, [
        el('span', { class: 'set-row-name', text: track.name }),
        el('span', { class: 'set-row-sub' }, artistLinks(track.artists, toArtist)),
      ]),
      el('span', { class: 'set-row-bpm', text: bpmText(track.uri) }),
      el('span', { class: 'set-row-time', text: formatDuration(track.duration_ms) }),
      remove,
    ]);
    const start = () => {
      if (dragged) return;
      playQueued(upcoming, keys.indexOf(key)).catch((error) => {
        log(`set : lecture refusée (${statusOf(error)})`);
        toast(error.message ?? String(error));
      });
    };
    node.addEventListener('click', start);
    node.addEventListener('keydown', (event) => {
      if (event.target !== node) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        start();
      } else if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault();
        remove.click();
      }
    });
    node.addEventListener('pointerdown', (event) => grab(event, node));
    menus.track(node, track);
    return node;
  }

  // Les liens d'enchaînement dépendent de l'ordre : ils sont refaits à chaque rendu, les lignes de titre sont gardées.
  function layout() {
    const parts = [];
    let previous = playing?.uri ?? null;
    keys.forEach((key, index) => {
      const node = rows.get(key);
      node.querySelector('.set-index').textContent = String(index + 1).padStart(2, '0');
      if (previous) parts.push(link(previous, upcoming[index].uri));
      parts.push(node);
      previous = upcoming[index].uri;
    });
    list.replaceChildren(...parts);
  }

  function slide(before) {
    if (reducedMotion.matches) return;
    for (const [key, node] of rows) {
      const from = before.get(key);
      if (from === undefined) continue;
      const shift = from - node.getBoundingClientRect().top;
      if (shift !== 0) node.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: SLIDE_MS, easing: SLIDE_EASING });
    }
  }

  function paintMeta() {
    const remaining = upcoming.reduce((total, track) => total + (track.duration_ms ?? 0), 0);
    const count = upcoming.length;
    meta.textContent = count ? `${count} titre${count > 1 ? 's' : ''} à suivre · ${Math.max(1, Math.round(remaining / MS_PER_MINUTE))} min` : 'Rien à suivre pour l’instant';
  }

  function render(data) {
    const current = isTrack(data?.currently_playing) ? data.currently_playing : null;
    const next = (Array.isArray(data?.queue) ? data.queue : []).filter(isTrack);
    const nextSignature = [current?.uri ?? '', ...next.map((track) => track.uri)].join(' ');
    if (nextSignature === signature) return;
    const firstRender = signature === null;
    signature = nextSignature;
    playing = current;
    upcoming = next;
    paintMeta();
    if (!next.length) {
      rows = new Map();
      keys = [];
      list.replaceChildren(el('p', { class: 'set-empty', text: current ? 'Rien après ce titre. Ajoute des titres à la file ou lance une playlist.' : 'La file est vide.' }));
      return;
    }
    const before = new Map([...rows].map(([key, node]) => [key, node.getBoundingClientRect().top]));
    const nextKeys = keysOf(next);
    const kept = new Map();
    nextKeys.forEach((key, index) => {
      const node = rows.get(key) ?? row(next[index], key);
      if (!rows.has(key) && !firstRender) node.classList.add('is-new');
      if (firstRender) node.style.setProperty('--i', index);
      kept.set(key, node);
    });
    rows = kept;
    keys = nextKeys;
    list.classList.toggle('is-settled', !firstRender);
    layout();
    if (!firstRender) slide(before);
  }

  function skeleton() {
    list.replaceChildren(el('div', { class: 'set-skeleton', attrs: { 'aria-hidden': 'true' } }, Array.from({ length: SKELETON_ROWS }, () => el('div', {}, [el('i'), el('span')]))));
  }

  async function load() {
    const current = ++loadToken;
    lastCall = performance.now();
    try {
      const data = await get(PATH_QUEUE);
      if (current !== loadToken || isStale(token) || held) return;
      render(data);
    } catch (error) {
      if (current !== loadToken || isStale(token)) return;
      log(`set : file illisible (${statusOf(error)})`);
      if (signature === null) {
        const retry = el('button', { class: 'set-retry', attrs: { type: 'button' }, text: 'Réessayer', on: { click: () => request() } });
        list.replaceChildren(el('div', { class: 'set-empty' }, [el('p', { text: 'La file de Spotify n’a pas pu être lue.' }), retry]));
      }
    }
  }

  function request(delay = 0) {
    if (held) return;
    clearTimeout(scheduled);
    const wait = Math.max(delay, lastCall + QUEUE_MIN_INTERVAL_MS - performance.now());
    scheduled = setTimeout(load, Math.max(0, wait));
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
      log(`set : modification refusée (${statusOf(error)})`);
      toast('Le set n’a pas pu être modifié.');
      signature = null;
    }
    setTimeout(() => {
      if (applyTimer !== null) return;
      held = false;
      request();
    }, HOLD_AFTER_MS);
  }

  // L'ordre choisi s'affiche tout de suite ; tant qu'il n'est pas chez Spotify, sa réponse ne l'écrase pas.
  function edit(next) {
    held = true;
    render({ currently_playing: playing, queue: next });
    clearTimeout(applyTimer);
    applyTimer = setTimeout(apply, APPLY_DELAY_MS);
  }

  function grab(down, node) {
    if (down.button !== 0 || down.target.closest('.set-remove, a')) return;
    dragged = false;
    let active = false;
    const others = () => [...rows.values()].filter((other) => other !== node);

    function move(event) {
      if (event.pointerId !== down.pointerId) return;
      if (!active) {
        if (Math.abs(event.clientY - down.clientY) < DRAG_START_PX) return;
        active = true;
        dragged = true;
        node.classList.add('is-dragging');
        list.classList.add('is-sorting');
      }
      const target = others().find((other) => {
        const box = other.getBoundingClientRect();
        return event.clientY < box.top + box.height / 2;
      }) ?? null;
      const order = [...rows.values()].filter((other) => other !== node);
      const at = target ? order.indexOf(target) : order.length;
      order.splice(at, 0, node);
      const current = [...rows.values()];
      if (order.every((other, index) => other === current[index])) return;
      const tops = new Map([...rows].map(([key, other]) => [key, other.getBoundingClientRect().top]));
      const byNode = new Map([...rows].map(([key, other]) => [other, key]));
      rows = new Map(order.map((other) => [byNode.get(other), other]));
      const byKey = new Map(keys.map((key, index) => [key, upcoming[index]]));
      keys = [...rows.keys()];
      upcoming = keys.map((key) => byKey.get(key));
      layout();
      slide(tops);
    }

    function drop(event) {
      if (event.pointerId !== down.pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('pointercancel', drop);
      if (!active) return;
      node.classList.remove('is-dragging');
      list.classList.remove('is-sorting');
      edit(upcoming.slice());
      setTimeout(() => { dragged = false; }, 0);
    }

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', drop);
    window.addEventListener('pointercancel', drop);
  }

  skeleton();
  let trackKey = null;
  const unsubscribe = player.subscribe((state) => {
    paintBar(state);
    if (rows.size && !list.classList.contains('is-sorting')) layout();
    const key = state.track?.uri ?? '';
    if (key !== trackKey) {
      const changed = trackKey !== null;
      trackKey = key;
      if (changed) request(QUEUE_SETTLE_MS);
    }
    paintDeck();
    if (!state.paused && frame === null) frame = requestAnimationFrame(glide);
  });
  const stopQueue = onQueueChange(() => request(QUEUE_SETTLE_MS));
  onLeave(() => {
    unsubscribe();
    stopQueue();
    clearTimeout(scheduled);
    if (frame !== null) cancelAnimationFrame(frame);
    if (applyTimer !== null) {
      clearTimeout(applyTimer);
      apply();
    }
  });

  load();
}
