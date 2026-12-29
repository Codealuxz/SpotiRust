import { request, log } from './bridge.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import * as player from './player.js';
import { withoutCredits } from './lyrics-credits.js';

const CACHE_LIMIT = 40;
const LINE_LIMIT = 600;
const LINE_TEXT_LIMIT = 300;
const ICON_EMPTY = 40;
const SKELETON_LINES = 7;
// La ligne s'allume un peu avant son horodatage : l'œil lit plus vite que la voix ne chante.
const LEAD_SECONDS = 0.2;
const FOCUS_RATIO = 0.35;
const MANUAL_SCROLL_PAUSE_MS = 3500;
const TIMESTAMP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
// Certaines paroles portent un horodatage par mot, entre chevrons ; sinon le rythme des mots est estimé.
const WORD_STAMP = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/;
const WORD_STAMPS = new RegExp(WORD_STAMP.source, 'g');
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
// Sans espaces dans la source, ces signes se collent quand même au mot qui précède.
const CLOSING = /^[,.…)’']/;
const CLOSING_GAP = /\s+(?=[,.…)’'])/g;
const SPACED_RATIO = 0.15;
const WORD_PADDING = 2;
const SECONDS_PER_WEIGHT = 0.085;
const MIN_LINE_SECONDS = 1.2;
const LINE_FILL = 0.92;
const LAST_LINE_SECONDS = 4;
// Texte sans horodatage : il défile au prorata de la lecture, en laissant passer l'intro et la fin.
const PLAIN_LEAD_RATIO = 0.06;
const PLAIN_TAIL_RATIO = 0.06;
// Au-delà, toutes les lignes ont le même flou : inutile de distinguer la 6e de la 60e.
const MAX_DISTANCE = 5;

const TEXTS = {
  idleTitle: 'Rien en lecture',
  idleText: 'Lance un titre pour afficher ses paroles.',
  noneTitle: 'Pas de paroles',
  noneText: 'Aucune parole n’est disponible pour ce titre.',
  instrumentalTitle: 'Titre instrumental',
  instrumentalText: 'Rien à chanter sur celui-ci.',
  errorTitle: 'Paroles indisponibles',
  errorText: 'Le service de paroles ne répond pas pour le moment.',
  retry: 'Réessayer',
  source: (name, unsynced) => `Paroles fournies par ${name ?? 'LRCLIB'}${unsynced ? ', sans synchronisation' : ''}`,
  gap: '· · ·',
};

const cache = new Map();
// L'aperçu, l'onglet et le plein écran demandent souvent le même titre au même moment.
const pending = new Map();

export const dropLyricsCache = () => cache.clear();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function remember(uri, result) {
  cache.delete(uri);
  cache.set(uri, result);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

// Mot par mot, la plupart des sources gardent leurs espaces (« Gimme|, |gimme ») ; quelques-unes les perdent tous.
function keepsSpaces(text) {
  const stamps = text.match(WORD_STAMPS)?.length ?? 0;
  const spaces = text.replace(TIMESTAMP, '').replace(WORD_STAMPS, '').match(/ /g)?.length ?? 0;
  return CJK.test(text) || spaces >= stamps * SPACED_RATIO;
}

export function parseSynced(text) {
  const lines = [];
  const spaced = keepsSpaces(text);
  for (const raw of text.split('\n')) {
    const stamps = [...raw.matchAll(TIMESTAMP)];
    if (stamps.length === 0) continue;
    const body = raw.replace(TIMESTAMP, '').trim().slice(0, LINE_TEXT_LIMIT);
    const words = (spaced ? body.replace(WORD_STAMPS, '') : body.replace(WORD_STAMPS, ' ').replace(CLOSING_GAP, '')).replace(/\s+/g, ' ').trim();
    for (const [, minutes, seconds, fraction = '0'] of stamps) {
      lines.push({ time: toSeconds(minutes, seconds, fraction), text: words, body });
    }
  }
  const sorted = lines.sort((first, second) => first.time - second.time).slice(0, LINE_LIMIT);
  sorted.forEach((line, index) => {
    line.words = timedWords(line, sorted[index + 1]?.time ?? line.time + LAST_LINE_SECONDS, spaced);
  });
  return sorted;
}

const toSeconds = (minutes, seconds, fraction = '0') => Number(minutes) * 60 + Number(seconds) + Number(`0.${fraction}`);

// Répartit les mots d'un passage entre deux instants, au prorata de leur longueur.
function spread(words, from, to) {
  const weights = words.map((word) => word.length + WORD_PADDING);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let before = 0;
  return words.map((word, index) => {
    const time = from + ((to - from) * before) / total;
    before += weights[index];
    return { text: word, time, end: from + ((to - from) * before) / total };
  });
}

// Recolle les morceaux d'un même mot (« Gimme » et « , »), qui sinon pourraient aussi se séparer en fin de ligne.
// Les idéogrammes restent un par un : collés, toute la ligne ne ferait qu'un seul mot.
function joinPieces(words) {
  const joined = [];
  for (const word of words) {
    const previous = joined.at(-1);
    if (previous && word.glued && !(CJK.test(previous.text.at(-1)) && CJK.test(word.text[0]))) {
      previous.text += word.text;
      previous.end = word.end;
    } else {
      joined.push(word);
    }
  }
  return joined;
}

function timedWords(line, nextTime, spaced) {
  const gap = Math.max(nextTime - line.time, 0);
  const pieces = line.body.split(WORD_STAMPS);
  if (pieces.length === 1) {
    const words = line.text.split(' ').filter(Boolean);
    const weight = words.reduce((sum, word) => sum + word.length + WORD_PADDING, 0);
    const sung = Math.min(gap * LINE_FILL, Math.max(MIN_LINE_SECONDS, weight * SECONDS_PER_WEIGHT));
    return spread(words, line.time, line.time + sung);
  }
  // split avec groupes capturants : texte, minutes, secondes, fraction, texte, …
  const passages = [{ time: line.time, raw: pieces[0], words: pieces[0].split(/\s+/).filter(Boolean) }];
  for (let index = 1; index < pieces.length; index += 4) {
    passages.push({ time: toSeconds(pieces[index], pieces[index + 1], pieces[index + 2]), raw: pieces[index + 3], words: pieces[index + 3].split(/\s+/).filter(Boolean) });
  }
  let open = false;
  return joinPieces(passages.flatMap((passage, index) => {
    const words = spread(passage.words, passage.time, passages[index + 1]?.time ?? nextTime);
    if (words.length) words[0].glued = open && !/^\s/.test(passage.raw) && (spaced || CLOSING.test(passage.raw));
    if (passage.raw) open = !/\s$/.test(passage.raw);
    return words;
  }));
}

function parsePlain(text) {
  return text.split('\n').map((line) => line.trim().slice(0, LINE_TEXT_LIMIT)).slice(0, LINE_LIMIT);
}

function interpret(reply, track) {
  if (reply?.status === 'none') return { kind: 'none' };
  if (reply?.status !== 'ok') return { kind: 'error' };
  const source = typeof reply.source === 'string' ? reply.source : null;
  const synced = typeof reply.synced === 'string' ? withoutCredits(parseSynced(reply.synced), track) : [];
  if (synced.some((line) => line.text)) return { kind: 'synced', lines: synced, source };
  const plain = typeof reply.plain === 'string' ? withoutCredits(parsePlain(reply.plain).map((text) => ({ text })), track).map((line) => line.text) : [];
  while (plain.length && !plain[0]) plain.shift();
  if (plain.length) return { kind: 'plain', lines: plain, source };
  return { kind: reply.instrumental === true ? 'instrumental' : 'none' };
}

async function fetchLyrics(track, durationMs) {
  const reply = await request('lyrics', {
    track: String(track.name ?? ''),
    artist: String(track.artists?.[0]?.name ?? ''),
    album: String(track.album?.name ?? ''),
    duration: durationMs / 1000,
  });
  const result = interpret(reply, track);
  log(`paroles : ${result.kind}${result.lines ? `, ${result.lines.length} lignes` : ''}`);
  if (result.kind !== 'error') remember(track.uri, result);
  return result;
}

function load(track, durationMs) {
  const cached = cache.get(track.uri);
  if (cached) return Promise.resolve(cached);
  if (!pending.has(track.uri)) {
    pending.set(track.uri, fetchLyrics(track, durationMs).finally(() => pending.delete(track.uri)));
  }
  return pending.get(track.uri);
}

export function prefetchLyrics(track, durationMs) {
  if (track?.uri && durationMs > 0) load(track, durationMs).catch(() => {});
}

// Faux seulement quand on sait qu'il n'y en a pas : une recherche en échec ne retire rien de l'interface.
export function lyricsAvailable(track, durationMs) {
  return load(track, durationMs).then((result) => result.kind !== 'none' && result.kind !== 'instrumental', () => true);
}

function message(title, text, action = null, compact = false) {
  if (compact) return el('div', { class: 'lyrics-compact-message' }, [el('p', { class: 'lyrics-note', text: title }), action]);
  return el('div', { class: 'side-empty' }, [icon('lyrics', ICON_EMPTY), el('h2', { class: 'side-empty-title', text: title }), el('p', { class: 'side-empty-text', text }), action]);
}

const clamp01 = (value) => Math.min(Math.max(value, 0), 1);

function skeleton() {
  return el('div', { class: 'lyrics-skeleton', attrs: { 'aria-hidden': 'true' } }, Array.from({ length: SKELETON_LINES }, () => el('span')));
}

function activeIndex(lines, seconds) {
  let low = 0;
  let high = lines.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (lines[middle].time <= seconds) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

// compact : aperçu de quelques lignes, sans crédit ni grands états vides.
export function createLyricsPane({ getScroller, isLive = () => true, compact = false, focusRatio = FOCUS_RATIO }) {
  const node = el('div', { class: compact ? 'lyrics is-compact' : 'lyrics' });
  let shownUri;
  let token = 0;
  let lines = [];
  let rows = [];
  let plain = null;
  let current = -1;
  let currentWord = -1;
  let following = false;
  let manualScrollAt = 0;

  const pauseFollow = () => {
    manualScrollAt = performance.now();
  };
  node.addEventListener('wheel', pauseFollow, { passive: true });
  node.addEventListener('touchmove', pauseFollow, { passive: true });

  function reset(content) {
    lines = [];
    plain = null;
    rows = [];
    current = -1;
    currentWord = -1;
    node.replaceChildren(...content.filter(Boolean));
  }

  function follow(row) {
    const scroller = getScroller();
    if (!scroller || performance.now() - manualScrollAt < MANUAL_SCROLL_PAUSE_MS) return;
    const top = scroller.scrollTop + row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight * focusRatio + row.offsetHeight / 2;
    scroller.scrollTo({ top, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  }

  function markWords(index, seconds) {
    const words = lines[index].words;
    const spans = rows[index].children;
    const word = activeIndex(words, seconds);
    if (word !== currentWord) {
      currentWord = word;
      for (let position = 0; position < spans.length; position++) {
        spans[position].classList.toggle('is-sung', position < word);
        spans[position].classList.toggle('is-singing', position === word);
        spans[position].style.setProperty('--p', position < word ? '1' : '0');
      }
    }
    if (word >= 0 && spans[word]) {
      const { time, end } = words[word];
      spans[word].style.setProperty('--p', String(clamp01((seconds - time) / Math.max(end - time, 0.01))));
    }
  }

  function placeRows(index) {
    rows.forEach((row, position) => {
      row.classList.toggle('is-active', position === index);
      const distance = Math.min(Math.abs(position - index), MAX_DISTANCE);
      if (row.distance === distance) return;
      row.distance = distance;
      row.classList.toggle('is-far', distance === MAX_DISTANCE);
      row.style.setProperty('--d', String(distance));
    });
  }

  // Texte sans horodatage : la ligne au niveau du repère avance au même rythme que la lecture.
  function scrollPlain() {
    const scroller = getScroller();
    const duration = player.getState().duration;
    if (!scroller || !(duration > 0) || performance.now() - manualScrollAt < MANUAL_SCROLL_PAUSE_MS) return;
    const progress = clamp01((player.currentPosition() / duration - PLAIN_LEAD_RATIO) / (1 - PLAIN_LEAD_RATIO - PLAIN_TAIL_RATIO));
    const box = plain.getBoundingClientRect();
    const top = scroller.scrollTop + box.top - scroller.getBoundingClientRect().top;
    const target = top + progress * box.height - scroller.clientHeight * focusRatio;
    // Le texte avance de quelques pixels par seconde : écrire à chaque image forcerait une mise en page pour rien.
    if (Math.abs(target - scroller.scrollTop) >= 1) scroller.scrollTop = target;
  }

  function update() {
    if (plain) {
      scrollPlain();
      return;
    }
    const seconds = player.currentPosition() / 1000 + LEAD_SECONDS;
    const index = activeIndex(lines, seconds);
    if (index !== current) {
      current = index;
      currentWord = -1;
      placeRows(index);
      if (index >= 0) follow(rows[index]);
    }
    if (index >= 0) markWords(index, seconds);
  }

  // Le suivi mot par mot tourne à chaque image, mais seulement tant que ce volet est réellement visible.
  function frame() {
    if (!node.isConnected || (lines.length === 0 && !plain) || !isLive()) {
      following = false;
      return;
    }
    update();
    // En pause la position ne bouge plus : une seule mise à jour, la relance vient du prochain tick.
    if (player.getState().paused) {
      following = false;
      return;
    }
    requestAnimationFrame(frame);
  }

  function tick() {
    if ((lines.length === 0 && !plain) || following) return;
    following = true;
    frame();
  }

  function syncedRow(line) {
    const gap = line.text === '';
    const content = gap ? [] : line.words.flatMap((word, index) => [index && !word.glued ? ' ' : null, el('span', { class: 'lyrics-word', text: word.text })]).filter(Boolean);
    return el('button', {
      class: gap ? 'lyrics-line is-gap' : 'lyrics-line',
      ...(gap ? { text: TEXTS.gap } : {}),
      attrs: gap ? { 'aria-hidden': 'true', tabindex: '-1' } : {},
      on: { click: () => player.seek(Math.round(line.time * 1000)).catch((error) => log(`paroles : saut refusé (${error.name})`)) },
    }, content);
  }

  function render(result, retry) {
    const credit = compact ? null : el('p', { class: 'lyrics-credit', text: TEXTS.source(result.source, result.kind === 'plain') });
    if (result.kind === 'synced') {
      reset([]);
      lines = result.lines;
      rows = lines.map(syncedRow);
      placeRows(-1);
      node.replaceChildren(...[el('div', { class: 'lyrics-lines' }, rows), credit].filter(Boolean));
      manualScrollAt = 0;
      tick();
    } else if (result.kind === 'plain') {
      const text = result.lines.map((line) => el('p', { class: line ? 'lyrics-plain-line' : 'lyrics-plain-line is-break', text: line }));
      const block = el('div', { class: 'lyrics-plain' }, text);
      reset([block, credit]);
      plain = block;
      manualScrollAt = 0;
      tick();
    } else if (result.kind === 'instrumental') {
      reset([message(TEXTS.instrumentalTitle, TEXTS.instrumentalText, null, compact)]);
    } else if (result.kind === 'none') {
      reset([message(TEXTS.noneTitle, TEXTS.noneText, null, compact)]);
    } else {
      reset([message(TEXTS.errorTitle, TEXTS.errorText, el('button', { class: 'side-button', text: TEXTS.retry, on: { click: retry } }), compact)]);
    }
  }

  async function show(track, durationMs) {
    const uri = track?.uri ?? null;
    if (uri === shownUri) return;
    shownUri = uri;
    const mine = ++token;
    if (!track) {
      reset([message(TEXTS.idleTitle, TEXTS.idleText, null, compact)]);
      return;
    }
    reset([skeleton()]);
    getScroller()?.scrollTo({ top: 0 });
    const result = await load(track, durationMs).catch((error) => {
      log(`paroles : demande en échec (${error?.name ?? 'inconnue'})`);
      return { kind: 'error' };
    });
    if (mine !== token) return;
    render(result, () => {
      shownUri = undefined;
      show(track, durationMs);
    });
  }

  return { node, show, tick };
}
