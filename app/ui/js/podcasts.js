// Podcasts : « Vos épisodes » (épisodes enregistrés et émissions suivies), page d'une émission, reprise là où l'écoute s'était arrêtée.
import { get } from './api.js';
import { el, formatDuration } from './dom.js';
import { icon } from './icons.js';
import * as player from './player.js';
import { markRecent, EPISODES_ID } from './library.js';
import { log } from './bridge.js';

const EPISODE_PAGE = 50;
const DATE_FORMAT = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
// Le texte d'un résumé d'épisode peut être long : la ligne n'en montre que le début.
const SUMMARY_LIMIT = 220;

export const showCard = (show) => ({
  name: show.name,
  sub: show.publisher || 'Podcast',
  images: show.images,
  route: { name: 'show', id: show.id },
});

function releaseDate(episode) {
  const parts = (episode.release_date ?? '').split('-').map(Number);
  if (parts.length < 3 || parts.some((part) => !Number.isFinite(part))) return episode.release_date ?? '';
  return DATE_FORMAT.format(new Date(parts[0], parts[1] - 1, parts[2]));
}

// Spotify garde où chaque épisode s'est arrêté ; un épisode fini repart du début.
function resumeOf(episode) {
  const point = episode.resume_point;
  if (!point || point.fully_played) return { position: 0, ratio: point?.fully_played ? 1 : 0 };
  const position = Math.max(0, point.resume_position_ms ?? 0);
  return { position, ratio: episode.duration_ms ? Math.min(1, position / episode.duration_ms) : 0 };
}

function progressBar(ratio) {
  const fill = el('i');
  fill.style.transform = `scaleX(${ratio.toFixed(3)})`;
  return el('div', { class: 'episode-progress' }, [fill]);
}

// « start » lance la lecture à partir de cet épisode, à la position donnée.
function episodeRow(episode, index, start, showName = '') {
  const { position, ratio } = resumeOf(episode);
  const left = episode.duration_ms ? Math.max(0, episode.duration_ms - position) : 0;
  const status = ratio >= 1 ? 'Écouté' : position > 0 ? `Encore ${formatDuration(left)}` : formatDuration(episode.duration_ms ?? 0);
  const play = () => start(episode, ratio >= 1 ? 0 : position);
  const summary = (episode.description ?? '').trim();
  const row = el('div', { class: 'episode', attrs: { role: 'button', tabindex: '0', 'aria-label': `Lire ${episode.name}` }, on: {
    click: play,
    keydown: (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      play();
    },
  } }, [
    el('span', { class: 'episode-play' }, [icon('play', 16)]),
    el('div', { class: 'episode-body' }, [
      el('div', { class: 'episode-name', text: episode.name }),
      summary ? el('div', { class: 'episode-summary', text: summary.length > SUMMARY_LIMIT ? `${summary.slice(0, SUMMARY_LIMIT)}…` : summary }) : null,
      el('div', { class: 'episode-meta' }, [
        showName ? el('span', { text: showName }) : null,
        el('span', { text: releaseDate(episode) }),
        el('span', { class: ratio >= 1 ? 'episode-status is-done' : 'episode-status', text: status }),
      ]),
      ratio > 0 && ratio < 1 ? progressBar(ratio) : null,
    ]),
  ]);
  row.style.setProperty('--i', Math.min(index, 20));
  return row;
}

// Les épisodes enregistrés se jouent comme une liste : du choisi jusqu'au dernier chargé.
export async function renderEpisodes(view, { head, cards, isStale, token, report }) {
  const [saved, followed] = await Promise.all([
    get('/v1/me/episodes', { limit: EPISODE_PAGE }),
    get('/v1/me/shows', { limit: EPISODE_PAGE }).catch((error) => {
      log(`émissions suivies indisponibles : ${error.status ?? error.name}`);
      return null;
    }),
  ]);
  if (isStale(token)) return;
  const episodes = [];
  const shows = (followed?.items ?? []).map((entry) => entry.show).filter(Boolean);
  head(view, { kind: 'Playlist', title: 'Vos épisodes', meta: `${saved?.total ?? 0} épisodes enregistrés · ${shows.length} émissions suivies` });
  if (shows.length) {
    view.append(el('h2', { class: 'section-title', text: 'Émissions suivies' }));
    cards(view, null, shows.map(showCard));
  }
  const list = el('div', { class: 'episodes' });
  view.append(el('h2', { class: 'section-title', text: 'Épisodes enregistrés' }), list);
  const start = (episode, positionMs) => {
    markRecent(EPISODES_ID);
    const uris = episodes.map((entry) => entry.uri);
    return player.play({ uris: uris.slice(uris.indexOf(episode.uri)), positionMs }).catch(report);
  };
  let next = saved?.next ?? null;
  const more = el('button', { class: 'search-more', attrs: { type: 'button' }, on: { click: () => load().catch(report) } }, [el('span', { text: 'Épisodes plus anciens' }), icon('chevron', 14)]);
  function append(page) {
    const found = (page?.items ?? []).map((entry) => entry?.episode).filter((episode) => episode?.uri);
    list.append(...found.map((episode) => episodeRow(episode, episodes.length + found.indexOf(episode), start, episode.show?.name ?? '')));
    episodes.push(...found);
    next = page?.next ?? null;
    more.hidden = !next;
  }
  async function load() {
    more.disabled = true;
    const page = await get('/v1/me/episodes', { limit: EPISODE_PAGE, offset: episodes.length });
    if (isStale(token)) return;
    append(page);
    more.disabled = false;
  }
  view.append(more);
  append(saved);
  if (episodes.length === 0) list.append(el('p', { class: 'empty', text: 'Aucun épisode enregistré. Sur un épisode, choisis « Ajouter à la bibliothèque ».' }));
}

export async function renderShow(view, route, { head, actionBar, isStale, token, report }) {
  const show = await get(`/v1/shows/${route.id}`);
  if (isStale(token)) return;
  const first = show.episodes;
  // Le plus récent épisode non fini : c'est lui que le bouton Lire reprend.
  const resume = () => (show.episodes?.items ?? []).find((episode) => episode && resumeOf(episode).ratio < 1);
  head(view, {
    kind: 'Podcast',
    title: show.name,
    meta: [show.publisher, Number.isFinite(show.total_episodes) ? `${show.total_episodes} épisodes` : null].filter(Boolean).join(' · '),
    images: show.images,
    bar: actionBar({
      entity: { kind: 'show', value: show },
      library: true,
      contextUri: show.uri,
      onPlay: () => {
        const episode = resume();
        return episode ? player.play({ contextUri: show.uri, offsetUri: episode.uri, positionMs: resumeOf(episode).position }) : player.play({ contextUri: show.uri });
      },
    }),
  });
  if (show.description) view.append(el('p', { class: 'show-description', text: show.description }));
  const list = el('div', { class: 'episodes' });
  view.append(el('h2', { class: 'section-title', text: 'Épisodes' }), list);
  let offset = 0;
  let index = 0;
  const more = el('button', { class: 'search-more', attrs: { type: 'button' }, on: { click: () => load().catch(report) } }, [el('span', { text: 'Épisodes plus anciens' }), icon('chevron', 14)]);
  async function load(page = null) {
    more.disabled = true;
    const current = page ?? await get(`/v1/shows/${route.id}/episodes`, { limit: EPISODE_PAGE, offset });
    if (isStale(token)) return;
    const episodes = (current?.items ?? []).filter(Boolean);
    offset += current?.items?.length ?? 0;
    const start = (episode, positionMs) => player.play({ contextUri: show.uri, offsetUri: episode.uri, positionMs });
    list.append(...episodes.map((episode) => episodeRow(episode, index++, start)));
    more.hidden = !current?.next;
    more.disabled = false;
  }
  view.append(more);
  await load(first);
  if (index === 0) list.append(el('p', { class: 'empty', text: 'Aucun épisode disponible.' }));
}
