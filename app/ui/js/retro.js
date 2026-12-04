import { get } from './api.js';
import { log } from './bridge.js';
import { el, cover, artistNames, formatDuration } from './dom.js';
import { icon } from './icons.js';
import * as player from './player.js';
import { localStats, importExport, readImport, forgetImport } from './history.js';
import { createThermal } from './thermal.js';
import { applyGenres, fetchGenres } from './genres.js';

// Deux appels par période, gardés six heures par le cache de l'API : la page ne peut pas déclencher de limitation.
const RANGES = [
  { id: 'short_term', label: '4 semaines' },
  { id: 'medium_term', label: '6 mois' },
  { id: 'long_term', label: '1 an' },
];
const DEFAULT_RANGE = 'long_term';
const TOP_LIMIT = 50;
const SHOWN = 10;
const GENRES_SHOWN = 8;
const HERO_COVER = 320;
const ROW_COVER = 96;
const LOCAL_DAYS = 14;
const LOCAL_TOP = 5;
const IMPORT_TOP = 10;
const MS_PER_MINUTE = 60000;
const MINUTES_PER_HOUR = 60;
const HOURS_FROM_MINUTES = 600;
const POPULAR_FROM = 60;
const NICHE_UNDER = 35;
const COUNT_MS = 900;
const MONTH_NAMES = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const STORY_SLIDE_MS = 8000;
const RECENT_YEARS = 2;
const SHARE_ARTISTS = 8;
const STORY_TOP = 5;
const STORY_COVER = 640;
const STORY_BACK_ZONE = 0.3;
const STORY_LABEL = 'Rétrospective en plein écran';
const STORY_CLOSE = 'Fermer la rétrospective';
const STORY_LEAVE_MS = 320;
const STORY_FIELD = { calm: 0.85, zoom: 1.35, shift: [0, -0.36], clear: true };
const BANNER_FIELD = { scene: 1, shift: [0.26, 0.1] };
const CARD_FIELD = { scene: 2, zoom: 1.5, shift: [0, -0.1] };
// Les extraits partent au tiers du titre, là où le morceau est lancé, pas sur son intro.
const EXCERPT_START = 0.36;
const DECK_PACK_MS = 2600;
const DECK_CARD_MS = 5200;
const SWIPE_DISTANCE = 90;
const SWIPE_SLOP = 8;
const SWIPE_TILT = 0.06;
const APP_MARK = 'SpotiRust';
// Les styles ne sont cherchés que pour les artistes qui pèsent dans le classement.
const GENRE_ARTISTS = 20;
const IMPORT_HINT = 'Demande ton « historique d’écoute étendu » dans les réglages de confidentialité de ton compte Spotify, puis choisis ici les fichiers JSON reçus. Ils sont lus sur ce Mac et seuls les classements sont gardés.';

const number = (value) => Math.round(value).toLocaleString('fr-FR');
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function duration(ms) {
  const minutes = ms / MS_PER_MINUTE;
  return minutes >= HOURS_FROM_MINUTES ? { value: minutes / MINUTES_PER_HOUR, unit: 'heures' } : { value: minutes, unit: 'minutes' };
}

function countUp(node, target) {
  if (reducedMotion() || target === 0) {
    node.textContent = number(target);
    return;
  }
  const start = performance.now();
  const step = (now) => {
    const progress = Math.min(1, (now - start) / COUNT_MS);
    node.textContent = number(target * (1 - (1 - progress) ** 3));
    if (progress < 1 && node.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function tile(label, value, note = null, { animate = false } = {}) {
  const figure = el('span', { class: 'retro-tile-value', text: animate ? '0' : String(value) });
  if (animate) queueMicrotask(() => countUp(figure, value));
  return el('div', { class: 'retro-tile' }, [el('span', { class: 'retro-tile-label', text: label }), figure, note ? el('span', { class: 'retro-tile-note', text: note }) : null]);
}

function bars(items, { tall = false } = {}) {
  const top = Math.max(...items.map((item) => item.value), 1);
  return el('div', { class: `retro-bars${tall ? ' is-tall' : ''}` }, items.map((item, index) => {
    const fill = el('i', { class: 'retro-bar-fill' });
    fill.style.setProperty('--share', (item.value / top).toFixed(3));
    fill.style.setProperty('--order', String(index));
    return el('div', { class: 'retro-bar', attrs: { title: item.title ?? '' } }, [el('span', { class: 'retro-bar-track' }, [fill]), el('span', { class: 'retro-bar-label', text: item.label })]);
  }));
}

function meters(items) {
  const top = Math.max(...items.map((item) => item.value), 1);
  return el('div', { class: 'retro-meters' }, items.map((item, index) => {
    const fill = el('b');
    fill.style.setProperty('--share', (item.value / top).toFixed(3));
    fill.style.setProperty('--order', String(index));
    return el('div', { class: 'retro-meter' }, [el('span', { class: 'retro-meter-name', text: item.label }), el('i', { class: 'retro-meter-track' }, [fill])]);
  }));
}

function rankedRow(position, { images = null, image = null, name, sub, value = null, tag = null, round = false, onClick = null }) {
  const art = images ? cover(images, ROW_COVER, round ? 'cover retro-row-cover is-round' : 'cover retro-row-cover') : el('span', { class: `cover retro-row-cover${round ? ' is-round' : ''}` }, image ? [el('img', { attrs: { src: image, alt: '', loading: 'lazy' } })] : [icon('disc', 18)]);
  const row = el(onClick ? 'button' : 'div', { class: 'retro-row', attrs: onClick ? { type: 'button' } : {} }, [
    el('span', { class: 'retro-rank', text: String(position) }),
    art,
    el('span', { class: 'retro-row-text' }, [el('span', { class: 'retro-row-name' }, [el('span', { text: name }), tag ? el('span', { class: 'retro-tag', text: tag }) : null]), sub ? el('span', { class: 'retro-row-sub', text: sub }) : null]),
    value ? el('span', { class: 'retro-row-value', text: value }) : null,
  ]);
  row.style.setProperty('--order', String(position - 1));
  if (onClick) row.addEventListener('click', onClick);
  return row;
}

// Les genres pèsent selon le rang de l'artiste : le premier compte plus que le cinquantième.
function genresOf(artists) {
  const weights = new Map();
  artists.forEach((artist, index) => {
    for (const genre of (artist.genres ?? []).filter((entry) => typeof entry === 'string')) weights.set(genre, (weights.get(genre) ?? 0) + (artists.length - index));
  });
  return [...weights].sort((first, second) => second[1] - first[1]).slice(0, GENRES_SHOWN).map(([label, value]) => ({ label, value }));
}

function decadeOf(tracks) {
  const counts = new Map();
  for (const track of tracks) {
    const year = Number.parseInt(track.album?.release_date ?? '', 10);
    if (Number.isFinite(year)) counts.set(Math.floor(year / 10) * 10, (counts.get(Math.floor(year / 10) * 10) ?? 0) + 1);
  }
  const best = [...counts].sort((first, second) => second[1] - first[1])[0];
  return best ? { decade: best[0], share: best[1] / tracks.length } : null;
}

function taste(tracks) {
  const scores = tracks.map((track) => track.popularity).filter(Number.isFinite);
  if (scores.length === 0) return null;
  const mean = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  return { mean, label: mean >= POPULAR_FROM ? 'plutôt grand public' : mean < NICHE_UNDER ? 'plutôt confidentiel' : 'entre les deux' };
}

const percent = (share) => `${Math.round(share * 100)} %`;
const yearOf = (track) => Number.parseInt(track.album?.release_date ?? '', 10);

// Tout ce qui se déduit des 50 titres préférés, sans autre appel : parts par artiste, par décennie, par album.
function digest(tracks) {
  const total = Math.max(tracks.length, 1);
  const count = (keyOf, labelOf) => {
    const groups = new Map();
    for (const track of tracks) {
      for (const item of [keyOf(track)].flat()) {
        if (item?.key === undefined || item.key === null) continue;
        const entry = groups.get(item.key) ?? { ...item, count: 0 };
        entry.count += 1;
        groups.set(item.key, entry);
      }
    }
    return [...groups.values()].sort((first, second) => second.count - first.count).map((entry) => ({ ...entry, share: entry.count / total, label: labelOf(entry) }));
  };
  const years = tracks.map(yearOf).filter(Number.isFinite);
  const thisYear = new Date().getFullYear();
  const lengths = tracks.map((track) => track.duration_ms).filter(Number.isFinite);
  return {
    artists: count((track) => (track.artists ?? []).map((artist) => ({ key: artist.id, name: artist.name })), (entry) => entry.name),
    decades: count((track) => (Number.isFinite(yearOf(track)) ? { key: Math.floor(yearOf(track) / 10) * 10 } : null), (entry) => `${entry.key}`).sort((first, second) => first.key - second.key),
    albums: count((track) => (track.album?.id ? { key: track.album.id, name: track.album.name, images: track.album.images } : null), (entry) => entry.name),
    recent: years.length ? years.filter((year) => year > thisYear - RECENT_YEARS).length / years.length : null,
    explicit: tracks.length ? tracks.filter((track) => track.explicit === true).length / tracks.length : null,
    meanLength: lengths.length ? lengths.reduce((sum, length) => sum + length, 0) / lengths.length : null,
    oldest: years.length ? Math.min(...years) : null,
  };
}

// Part des titres du moment qui sont aussi dans le classement de l'année.
function loyalty(ranges) {
  const recent = ranges.short_term?.tracks ?? [];
  const yearly = new Set((ranges.long_term?.tracks ?? []).map((track) => track.uri));
  return recent.length && yearly.size ? recent.filter((track) => yearly.has(track.uri)).length / recent.length : null;
}

function trackTag(track, ranges) {
  const inRange = (id) => (ranges[id]?.tracks ?? []).some((entry) => entry.uri === track.uri);
  if (inRange('short_term') && inRange('medium_term') && inRange('long_term')) return 'Indétrônable';
  if (inRange('short_term') && !inRange('long_term')) return 'Nouveau';
  return null;
}

function shares(title, note, items) {
  const top = Math.max(...items.map((item) => item.share), Number.EPSILON);
  return el('section', { class: 'retro-panel' }, [
    el('h2', { class: 'section-title', text: title }),
    note ? el('p', { class: 'retro-note', text: note }) : null,
    el('div', { class: 'retro-shares' }, items.map((item, index) => {
      const fill = el('b');
      fill.style.setProperty('--share', (item.share / top).toFixed(3));
      fill.style.setProperty('--order', String(index));
      return el('div', { class: 'retro-share' }, [el('span', { class: 'retro-share-name', text: item.label }), el('i', { class: 'retro-meter-track' }, [fill]), el('span', { class: 'retro-share-value', text: percent(item.share) })]);
    })),
  ]);
}

function expandable(title, rows) {
  const list = el('div', { class: 'retro-list' }, rows.slice(0, SHOWN));
  const more = rows.length > SHOWN ? el('button', { class: 'retro-more', attrs: { type: 'button' } }, [el('span', { text: `Voir les ${rows.length}` }), icon('chevron', 14)]) : null;
  more?.addEventListener('click', () => {
    list.append(...rows.slice(SHOWN));
    more.remove();
  });
  return el('section', { class: 'retro-panel' }, [el('h2', { class: 'section-title', text: title }), list, more]);
}

function rankings(artists, tracks, ranges, { navigate, report }) {
  const uris = tracks.map((track) => track.uri).filter(Boolean);
  const playFrom = (track) => player.play({ uris, offsetUri: track.uri }).catch(report);
  const facts = digest(tracks);
  const shareOf = new Map(facts.artists.map((entry) => [entry.key, entry]));
  const nodes = [];
  const [firstArtist] = artists;
  const [firstTrack] = tracks;
  if (firstArtist || firstTrack) {
    const firstShare = firstArtist && shareOf.get(firstArtist.id);
    nodes.push(el('div', { class: 'retro-heroes' }, [
      firstArtist ? el('button', { class: 'retro-hero', attrs: { type: 'button' }, on: { click: () => navigate({ name: 'artist', id: firstArtist.id }) } }, [
        cover(firstArtist.images, HERO_COVER, 'cover retro-hero-cover is-round'),
        el('span', { class: 'retro-hero-text' }, [
          el('span', { class: 'retro-hero-kind', text: 'Ton artiste n°1' }),
          el('span', { class: 'retro-hero-name', text: firstArtist.name }),
          el('span', { class: 'retro-hero-sub', text: firstShare ? `${firstShare.count} titre${firstShare.count > 1 ? 's' : ''} dans ton top ${tracks.length}, soit ${percent(firstShare.share)}` : (firstArtist.genres ?? []).slice(0, 2).join(' · ') }),
        ]),
      ]) : null,
      firstTrack ? el('button', { class: 'retro-hero', attrs: { type: 'button' }, on: { click: () => playFrom(firstTrack) } }, [
        cover(firstTrack.album?.images, HERO_COVER, 'cover retro-hero-cover'),
        el('span', { class: 'retro-hero-text' }, [
          el('span', { class: 'retro-hero-kind', text: 'Ton titre n°1' }),
          el('span', { class: 'retro-hero-name', text: firstTrack.name }),
          el('span', { class: 'retro-hero-sub', text: [artistNames(firstTrack.artists), Number.isFinite(yearOf(firstTrack)) ? yearOf(firstTrack) : null].filter(Boolean).join(' · ') }),
        ]),
      ]) : null,
    ]));
  }
  const genres = genresOf(artists);
  const decade = decadeOf(tracks);
  const flavour = taste(tracks);
  const loyal = loyalty(ranges);
  const [album] = facts.albums;
  const tiles = [
    genres[0] ? tile('Genre dominant', genres[0].label) : null,
    decade ? tile('Ta décennie', `Années ${decade.decade}`, `${percent(decade.share)} de tes titres préférés`) : null,
    tracks.length ? tile('Artistes différents', facts.artists.length, `dans tes ${tracks.length} titres préférés`, { animate: true }) : null,
    facts.recent !== null ? tile('Nouveautés', percent(facts.recent), `sorties depuis ${new Date().getFullYear() - RECENT_YEARS + 1}`) : null,
    loyal !== null ? tile('Fidélité', percent(loyal), 'de tes titres du mois sont aussi dans ton année') : null,
    facts.meanLength !== null ? tile('Durée moyenne', formatDuration(facts.meanLength), 'par titre') : null,
    facts.explicit !== null ? tile('Titres explicites', percent(facts.explicit)) : null,
    facts.oldest !== null ? tile('Titre le plus ancien', facts.oldest) : null,
    album && album.count > 1 ? tile('Album le plus présent', album.name, `${album.count} titres, ${percent(album.share)} de ton top`) : null,
    flavour ? tile('Popularité moyenne', Math.round(flavour.mean), `sur 100 : ${flavour.label}`, { animate: true }) : null,
  ].filter(Boolean);
  if (tiles.length) nodes.push(el('div', { class: 'retro-tiles' }, tiles));
  nodes.push(el('div', { class: 'retro-columns' }, [
    expandable('Artistes', artists.map((artist, index) => {
      const share = shareOf.get(artist.id);
      return rankedRow(index + 1, { images: artist.images, name: artist.name, sub: (artist.genres ?? [])[0] ?? null, value: share ? `${share.count} titre${share.count > 1 ? 's' : ''} · ${percent(share.share)}` : null, round: true, onClick: () => navigate({ name: 'artist', id: artist.id }) });
    })),
    expandable('Titres', tracks.map((track, index) => rankedRow(index + 1, {
      images: track.album?.images, name: track.name, sub: artistNames(track.artists), tag: trackTag(track, ranges),
      value: [Number.isFinite(yearOf(track)) ? yearOf(track) : null, Number.isFinite(track.duration_ms) ? formatDuration(track.duration_ms) : null].filter(Boolean).join(' · '),
      onClick: () => playFrom(track),
    }))),
  ]));
  if (facts.artists.length > 1) nodes.push(shares('Qui pèse le plus dans ton top', `Part de tes ${tracks.length} titres préférés signée par chaque artiste.`, facts.artists.slice(0, SHARE_ARTISTS)));
  if (facts.decades.length > 1) nodes.push(shares('Tes époques', 'Répartition de tes titres préférés par décennie de sortie.', facts.decades.map((entry) => ({ ...entry, label: `Années ${entry.label}` }))));
  if (genres.length > 1) nodes.push(el('section', { class: 'retro-panel' }, [el('h2', { class: 'section-title', text: 'Tes genres' }), meters(genres)]));
  return nodes;
}

function localSection() {
  const stats = localStats(LOCAL_DAYS);
  const since = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }).format(stats.since);
  const total = duration(stats.ms);
  const dayLabel = new Intl.DateTimeFormat('fr-FR', { weekday: 'narrow' });
  const dayTitle = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  const children = [
    el('h2', { class: 'section-title', text: 'Tes écoutes dans SpotiRust' }),
    el('p', { class: 'retro-note', text: `Comptées par l’app depuis le ${since}. Spotify ne donne ni minutes ni nombre d’écoutes : seul ce que tu joues ici est compté.` }),
    el('div', { class: 'retro-tiles' }, [
      tile(`${total.unit[0].toUpperCase()}${total.unit.slice(1)} d’écoute`, total.value, null, { animate: true }),
      tile('Écoutes', stats.plays, 'de plus de 30 secondes', { animate: true }),
      tile('Titres différents', stats.tracks.length >= 50 ? '50+' : stats.tracks.length),
    ]),
    bars(stats.days.map((day) => ({ value: day.ms, label: dayLabel.format(day.date), title: `${dayTitle.format(day.date)} : ${number(day.ms / MS_PER_MINUTE)} min` })), { tall: true }),
  ];
  if (stats.tracks.length) {
    children.push(el('div', { class: 'retro-list' }, stats.tracks.slice(0, LOCAL_TOP).map((track, index) => rankedRow(index + 1, {
      image: track.image, name: track.name, sub: track.artist, value: `${number(track.ms / MS_PER_MINUTE)} min · ${track.n} écoute${track.n > 1 ? 's' : ''}`,
    }))));
  }
  return el('section', { class: 'retro-panel' }, children);
}

function importSection(report) {
  const body = el('div', { class: 'retro-import-body' });
  const input = el('input', { class: 'retro-file', attrs: { type: 'file', accept: '.json,application/json', multiple: true, 'aria-label': 'Fichiers JSON de l’export Spotify' } });
  const pick = el('button', { class: 'button retro-import-button', attrs: { type: 'button' }, on: { click: () => input.click() } }, [icon('plus', 16), el('span', { text: 'Importer mon export Spotify' })]);

  function showYear(years, name, chips) {
    const year = years[name];
    const total = duration(year.ms);
    chips.forEach((chip) => chip.setAttribute('aria-pressed', String(chip.dataset.year === name)));
    const content = [
      el('div', { class: 'retro-tiles' }, [
        tile(`${total.unit[0].toUpperCase()}${total.unit.slice(1)} d’écoute`, total.value, null, { animate: true }),
        tile('Écoutes', year.plays, 'de plus de 30 secondes', { animate: true }),
        tile('Artistes', year.artistCount, null, { animate: true }),
        tile('Titres', year.trackCount, null, { animate: true }),
      ]),
      bars(year.months.map((ms, index) => ({ value: ms, label: MONTH_NAMES[index], title: `${MONTH_NAMES[index]} : ${number(ms / MS_PER_MINUTE)} min` })), { tall: true }),
      el('div', { class: 'retro-columns' }, [
        el('div', { class: 'retro-list' }, year.artists.slice(0, IMPORT_TOP).map((artist, index) => rankedRow(index + 1, { name: artist.name, sub: `${number(artist.ms / MS_PER_MINUTE)} min`, round: true }))),
        el('div', { class: 'retro-list' }, year.tracks.slice(0, IMPORT_TOP).map((track, index) => rankedRow(index + 1, {
          name: track.name, sub: `${track.artist} · ${track.n} écoute${track.n > 1 ? 's' : ''}`, onClick: track.uri ? () => player.play({ uris: [track.uri] }).catch(report) : null,
        }))),
      ]),
    ];
    body.querySelector('.retro-year')?.remove();
    body.append(el('div', { class: 'retro-year' }, content));
  }

  function show(years) {
    if (!years) {
      body.replaceChildren(el('p', { class: 'retro-note', text: IMPORT_HINT }), pick);
      return;
    }
    const names = Object.keys(years).sort().reverse();
    const chips = names.map((name) => el('button', { class: 'thumb-choice', text: name, attrs: { type: 'button', 'data-year': name } }));
    chips.forEach((chip) => chip.addEventListener('click', () => showYear(years, chip.dataset.year, chips)));
    const forget = el('button', { class: 'retro-more', attrs: { type: 'button' }, on: { click: () => {
      forgetImport();
      show(null);
    } } }, [icon('trash', 14), el('span', { text: 'Oublier l’export' })]);
    body.replaceChildren(el('div', { class: 'retro-import-head' }, [el('div', { class: 'thumb-row', attrs: { role: 'group', 'aria-label': 'Année' } }, chips), pick, forget]));
    showYear(years, names[0], chips);
  }

  input.addEventListener('change', async () => {
    const files = [...input.files];
    input.value = '';
    if (files.length === 0) return;
    pick.disabled = true;
    try {
      const years = await importExport(files);
      if (years) show(years);
      else report(new Error('Aucune écoute trouvée dans ces fichiers : choisis les fichiers JSON de l’export Spotify.'));
    } catch (error) {
      log(`rétrospective : import en échec (${error.name})`);
      report(new Error('Import impossible : l’export est peut-être trop gros pour être gardé.'));
    } finally {
      pick.disabled = false;
    }
  });
  show(readImport());
  return el('section', { class: 'retro-panel' }, [el('h2', { class: 'section-title', text: 'Tout ton historique Spotify' }), body, input]);
}

const line = (className, text, order) => {
  const node = el('span', { class: `story-line ${className}`, text });
  node.style.setProperty('--order', String(order));
  return node;
};

function storyList(kind, rows) {
  return [line('story-kind', kind, 0), el('div', { class: 'story-ranks' }, rows.map((row, index) => {
    const node = el('div', { class: 'story-rank' }, [el('span', { class: 'story-rank-number', text: String(index + 1) }), row.art, el('span', { class: 'story-rank-text' }, [el('span', { class: 'story-rank-name', text: row.name }), row.sub ? el('span', { class: 'story-rank-sub', text: row.sub }) : null])]);
    node.style.setProperty('--order', String(index + 1));
    return node;
  }))];
}

const trackBy = (tracks, artist) => tracks.find((track) => (track.artists ?? []).some((entry) => entry.id === artist.id)) ?? null;

// Paquet de cartes : il s'ouvre, puis les cartes se balaient une à une du dernier rang au premier.
function artistDeck(artists, tracks, facts) {
  const top = artists.slice(0, STORY_TOP);
  const year = new Date().getFullYear();
  const pack = el('div', { class: 'deck-pack' }, [
    el('span', { class: 'deck-pack-top' }),
    el('span', { class: 'deck-pack-rings' }),
    el('span', { class: 'deck-pack-title', text: `Top ${top.length}` }),
    el('span', { class: 'deck-pack-sub', text: 'Artistes' }),
    el('span', { class: 'deck-pack-mark', text: `${APP_MARK} ${year}` }),
    el('span', { class: 'deck-card-holo' }),
    el('span', { class: 'deck-card-glare' }),
  ]);
  const cards = top.map((artist, index) => {
    const share = facts.artists.find((entry) => entry.key === artist.id);
    const stat = (label, value) => el('span', { class: 'deck-stat' }, [el('span', { class: 'deck-stat-label', text: label }), el('span', { class: 'deck-stat-value', text: value })]);
    const genre = (artist.genres ?? [])[0];
    const card = el('div', { class: `deck-card is-rank-${index + 1}` }, [
      el('div', { class: 'deck-card-face' }, [
        cover(artist.images, STORY_COVER, 'cover deck-card-photo'),
        el('span', { class: 'deck-card-name', text: artist.name }),
        // Sans chiffre connu pour cet artiste, la carte reste sans ligne de statistiques.
        share ? el('div', { class: 'deck-card-stats' }, [stat('Dans ton top', `${share.count} titre${share.count > 1 ? 's' : ''}`), stat('Part de tes titres', percent(share.share))]) : genre ? el('span', { class: 'deck-card-genre', text: genre }) : null,
      ]),
      el('div', { class: 'deck-card-tab' }, [el('span', { class: 'deck-card-mark', text: `${APP_MARK} ${year}` }), el('span', { class: 'deck-card-kind', text: `Ton artiste n°${index + 1}` })]),
      el('span', { class: 'deck-card-holo' }),
      el('span', { class: 'deck-card-glare' }),
    ]);
    return card;
  });
  const label = el('span', { class: 'deck-label' });
  const hint = el('span', { class: 'deck-hint' });
  const stack = el('div', { class: 'deck-stack' }, [...cards].reverse());
  const root = el('div', { class: 'deck' }, [label, el('div', { class: 'deck-stage' }, [pack, stack]), hint]);
  const deck = { steps: top.length + 1, onSwipe: null, swiped: false };
  const rankAt = (step) => top.length - step + 1;

  deck.show = (step) => {
    const onTop = rankAt(step);
    root.classList.toggle('is-open', step > 0);
    label.textContent = step > 0 ? `N° ${onTop}` : `Ton top ${top.length} artistes`;
    hint.textContent = step === 0 ? 'Clique pour ouvrir le paquet' : onTop > 1 ? 'Balaie la carte vers la droite pour voir la suite' : 'Ton artiste n°1';
    cards.forEach((card, index) => {
      const rank = index + 1;
      card.classList.toggle('is-gone', step > 0 && rank > onTop);
      card.classList.toggle('is-top', step > 0 && rank === onTop);
      card.style.setProperty('--depth', String(Math.max(0, onTop - rank)));
      card.style.zIndex = String(top.length - Math.max(0, onTop - rank));
    });
  };
  deck.durationOf = (step) => (step === 0 ? DECK_PACK_MS : DECK_CARD_MS);
  deck.trackOf = (step) => (step === 0 ? null : trackBy(tracks, top[rankAt(step) - 1]));

  // La carte du dessus (ou le paquet fermé) s'incline vers le curseur ; le reflet et l'hologramme suivent.
  const stage = root.querySelector('.deck-stage');
  const held = () => (root.classList.contains('is-open') ? cards.find((card) => card.classList.contains('is-top')) : pack);
  stage.addEventListener('pointermove', (event) => {
    const target = held();
    if (!target) return;
    const box = stage.getBoundingClientRect();
    target.classList.add('is-held');
    target.style.setProperty('--px', String(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width))));
    target.style.setProperty('--py', String(Math.min(1, Math.max(0, (event.clientY - box.top) / box.height))));
  });
  stage.addEventListener('pointerleave', () => {
    for (const node of [pack, ...cards]) {
      node.classList.remove('is-held');
      node.style.removeProperty('--px');
      node.style.removeProperty('--py');
    }
  });

  let drag = null;
  stack.addEventListener('pointerdown', (event) => {
    const card = event.target.closest('.deck-card.is-top');
    if (!card) return;
    drag = { card, x: event.clientX, moved: 0 };
    card.setPointerCapture(event.pointerId);
  });
  stack.addEventListener('pointermove', (event) => {
    if (!drag) return;
    drag.moved = event.clientX - drag.x;
    if (Math.abs(drag.moved) < SWIPE_SLOP) return;
    drag.card.classList.add('is-dragged');
    drag.card.style.setProperty('--drag', `${drag.moved}px`);
    drag.card.style.setProperty('--spin', `${drag.moved * SWIPE_TILT}deg`);
  });
  const release = () => {
    if (!drag) return;
    const { card, moved } = drag;
    drag = null;
    card.classList.remove('is-dragged');
    card.style.removeProperty('--drag');
    card.style.removeProperty('--spin');
    if (Math.abs(moved) < SWIPE_SLOP) return;
    // Le clic qui suit le glisser ne doit pas avancer une deuxième fois.
    deck.swiped = true;
    if (moved > SWIPE_DISTANCE) deck.onSwipe?.();
  };
  stack.addEventListener('pointerup', release);
  stack.addEventListener('pointercancel', release);
  return { root, deck };
}

// Carte de fin : la pochette du titre n°1 sur le fond animé, les deux classements, deux chiffres.
function recapCard({ artists, tracks, genres, local, rangeLabel }) {
  const column = (title, names) => el('div', { class: 'recap-column' }, [el('span', { class: 'recap-label', text: title }), el('ol', { class: 'recap-list' }, names.map((name, index) => el('li', {}, [el('span', { class: 'recap-rank', text: String(index + 1) }), el('span', { class: 'recap-name', text: name })])))]);
  const figure = (title, value) => el('div', { class: 'recap-column' }, [el('span', { class: 'recap-label', text: title }), el('span', { class: 'recap-figure', text: value })]);
  const listened = local.ms >= MS_PER_MINUTE;
  const canvas = el('canvas', { class: 'recap-field', attrs: { 'aria-hidden': 'true' } });
  const art = tracks[0]?.album?.images ?? artists[0]?.images;
  const card = el('div', { class: 'story-recap recap-card' }, [
    el('div', { class: 'recap-top' }, [canvas, art ? cover(art, STORY_COVER, 'cover recap-cover') : null]),
    el('div', { class: 'recap-body' }, [
      column('Top artistes', artists.slice(0, STORY_TOP).map((artist) => artist.name)),
      column('Top titres', tracks.slice(0, STORY_TOP).map((track) => track.name)),
      genres.length ? column('Top styles', genres.slice(0, STORY_TOP).map((genre) => genre.label.charAt(0).toUpperCase() + genre.label.slice(1))) : null,
      listened ? figure('Minutes dans SpotiRust', number(local.ms / MS_PER_MINUTE)) : null,
    ]),
    el('div', { class: 'recap-foot' }, [el('span', { class: 'recap-mark', text: APP_MARK }), el('span', { class: 'recap-range', text: `Rétrospective · ${rangeLabel}` })]),
  ]);
  return { card, canvas };
}

// Les diapositives sont construites à l'ouverture, à partir de ce que la page a déjà chargé : aucun appel de plus.
function storySlides({ artists, tracks, ranges, rangeLabel }) {
  const facts = digest(tracks);
  const loyal = loyalty(ranges);
  const genres = genresOf(artists);
  const decade = decadeOf(tracks);
  const flavour = taste(tracks);
  const local = localStats(1);
  const [firstArtist] = artists;
  const [firstTrack] = tracks;
  const slides = [];
  const add = (children, extra = {}) => slides.push({ children: children.filter(Boolean), ...extra });
  add([line('story-kind', `Sur ${rangeLabel}`, 0), line('story-big', 'Ta musique en chiffres', 1), line('story-sub', 'Voici ce que tu as le plus écouté.', 2)], { track: tracks[1] ?? firstTrack });
  if (firstArtist) {
    const { root, deck } = artistDeck(artists, tracks, facts);
    add([root], { deck });
  }
  if (firstTrack) {
    add([line('story-kind', 'Ton titre n°1', 0), cover(firstTrack.album?.images, STORY_COVER, 'cover story-cover'), line('story-big', firstTrack.name, 2), line('story-sub', artistNames(firstTrack.artists), 3)], { track: firstTrack });
    add(storyList('Tes 5 titres', tracks.slice(0, STORY_TOP).map((track) => ({ art: cover(track.album?.images, ROW_COVER, 'cover story-rank-cover'), name: track.name, sub: artistNames(track.artists) }))));
  }
  if (genres[0]) add([line('story-kind', 'Ton genre dominant', 0), line('story-big', genres[0].label, 1), genres.length > 1 ? line('story-sub', `Puis ${genres.slice(1, 4).map((genre) => genre.label).join(', ')}.`, 2) : null]);
  if (decade) add([line('story-kind', 'Ta décennie', 0), line('story-huge', `${decade.decade}`, 1), line('story-sub', `${percent(decade.share)} de tes titres préférés en viennent.`, 2), flavour ? line('story-sub', `Tes goûts sont ${flavour.label}.`, 3) : null], { track: tracks[2] });
  if (facts.recent !== null) add([line('story-kind', 'Nouveautés', 0), line('story-huge', percent(facts.recent), 1), line('story-sub', `de tes titres préférés sont sortis depuis ${new Date().getFullYear() - RECENT_YEARS + 1}.`, 2), facts.oldest !== null ? line('story-sub', `Le plus ancien date de ${facts.oldest}.`, 3) : null]);
  if (loyal !== null) add([line('story-kind', 'Fidélité', 0), line('story-huge', percent(loyal), 1), line('story-sub', 'de tes titres du mois étaient déjà dans ton année.', 2)], { track: tracks[3] });
  add([line('story-kind', 'Variété', 0), line('story-huge', String(facts.artists.length), 1), line('story-sub', `artistes différents dans tes ${tracks.length} titres préférés.`, 2), facts.meanLength !== null ? line('story-sub', `Durée moyenne d’un titre : ${formatDuration(facts.meanLength)}.`, 3) : null], { track: tracks[4] });
  if (local.ms >= MS_PER_MINUTE) {
    const total = duration(local.ms);
    const figure = line('story-huge', '0', 1);
    figure.dataset.count = String(total.value);
    add([line('story-kind', 'Dans SpotiRust', 0), figure, line('story-sub', `${total.unit} d’écoute, en ${number(local.plays)} écoutes.`, 2)]);
  }
  log(`rétrospective : ${genres.length} styles connus`);
  const { card, canvas } = recapCard({ artists, tracks, genres, local, rangeLabel });
  add([card], { track: firstTrack, canvas });
  return slides;
}

function openStory(data) {
  const pages = storySlides(data);
  const slides = pages.map((page) => el('div', { class: 'story-slide' }, [el('div', { class: 'story-content' }, page.children)]));
  const canvas = el('canvas', { class: 'story-field', attrs: { 'aria-hidden': 'true' } });
  const segments = slides.map(() => el('i', { class: 'story-segment' }, [el('b')]));
  const close = el('button', { class: 'story-close', attrs: { type: 'button', title: STORY_CLOSE, 'aria-label': STORY_CLOSE } }, [icon('close', 18)]);
  const playingText = el('span', { class: 'story-playing-text' });
  const playing = el('div', { class: 'story-playing', attrs: { 'aria-live': 'polite' } }, [el('span', { class: 'story-playing-bars' }, [el('i'), el('i'), el('i')]), playingText]);
  const root = el('div', { class: 'story', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': STORY_LABEL } }, [canvas, el('div', { class: 'story-progress' }, segments), playing, close, ...slides]);
  const fields = [];
  // Le bandeau de la page reste sous la story floutée : l'animer forcerait à recalculer le flou à chaque image.
  bannerField?.pause();
  let current = -1;
  let step = 0;
  let timer = null;
  let playingUri = null;
  // La lecture d'avant est relevée une fois, puis remise à la fermeture si la rétrospective a lancé un extrait.
  const before = player.rememberPlayback().catch(() => null);

  function excerpt(track) {
    if (!track?.uri || track.uri === playingUri) return;
    playingUri = track.uri;
    playingText.textContent = `${track.name} · ${artistNames(track.artists)}`;
    playing.classList.add('is-on');
    before
      .then(() => player.playExcerpt(track.uri, Math.round((track.duration_ms ?? 0) * EXCERPT_START)))
      .catch((error) => log(`rétrospective : extrait refusé (${error.status ?? error.message})`));
  }

  function leave() {
    clearTimeout(timer);
    document.removeEventListener('keydown', onKey, true);
    document.body.classList.remove('is-story');
    root.classList.add('is-leaving');
    if (playingUri) {
      before
        .then((snapshot) => player.restoreRemembered(snapshot))
        .catch((error) => log(`rétrospective : lecture d’avant non remise (${error.status ?? error.name})`));
    }
    setTimeout(() => {
      fields.forEach((field) => field.stop());
      root.remove();
      bannerField?.resume();
    }, STORY_LEAVE_MS);
  }

  function settle() {
    const { deck, track } = pages[current];
    deck?.show(step);
    excerpt(deck ? deck.trackOf(step) : track);
    clearTimeout(timer);
    timer = setTimeout(() => advance(1), deck ? deck.durationOf(step) : STORY_SLIDE_MS);
  }

  function go(index, fromEnd = false) {
    if (index >= slides.length) {
      leave();
      return;
    }
    current = Math.max(0, index);
    const { deck } = pages[current];
    step = deck && fromEnd ? deck.steps - 1 : 0;
    fields[0]?.show(current);
    pages.forEach((page, position) => (position === current ? page.field?.resume() : page.field?.pause()));
    slides.forEach((slide, position) => slide.classList.toggle('is-active', position === current));
    segments.forEach((segment, position) => {
      segment.classList.toggle('is-done', position < current);
      segment.classList.remove('is-running');
    });
    const total = deck ? Array.from({ length: deck.steps }, (_, position) => deck.durationOf(position)).reduce((sum, ms) => sum + ms, 0) : STORY_SLIDE_MS;
    segments[current].style.setProperty('--story-ms', `${total}ms`);
    // Relire la largeur force le redémarrage de l'animation de la barre quand on revient sur une diapositive.
    void segments[current].offsetWidth;
    segments[current].classList.add('is-running');
    const figure = slides[current].querySelector('[data-count]');
    if (figure) countUp(figure, Number(figure.dataset.count));
    settle();
  }

  function advance(direction) {
    const deck = pages[current]?.deck;
    if (deck && step + direction >= 0 && step + direction < deck.steps) {
      step += direction;
      settle();
    } else {
      go(current + direction, direction < 0);
    }
  }

  function onKey(event) {
    event.stopPropagation();
    if (event.key === 'Escape') leave();
    else if (event.key === 'ArrowLeft') advance(-1);
    else if (event.key === 'ArrowRight' || event.key === ' ') advance(1);
    else return;
    event.preventDefault();
  }

  close.addEventListener('click', (event) => {
    event.stopPropagation();
    leave();
  });
  root.addEventListener('click', (event) => {
    const deck = pages[current]?.deck;
    if (deck?.swiped) {
      deck.swiped = false;
      return;
    }
    advance(event.clientX < window.innerWidth * STORY_BACK_ZONE ? -1 : 1);
  });
  pages.forEach((page) => {
    if (page.deck) page.deck.onSwipe = () => advance(1);
  });
  document.addEventListener('keydown', onKey, true);
  document.body.append(root);
  document.body.classList.add('is-story');
  try {
    const still = reducedMotion();
    const main = createThermal(canvas, { still, ...STORY_FIELD });
    if (main) fields.push(main);
    for (const page of pages) {
      const extra = page.canvas && main ? createThermal(page.canvas, { still, paused: true, ...CARD_FIELD }) : null;
      if (!extra) continue;
      page.field = extra;
      fields.push(extra);
    }
  } catch (error) {
    log(`rétrospective : fond animé indisponible (${error.message})`);
  }
  requestAnimationFrame(() => {
    root.classList.add('is-open');
    go(0);
    close.focus({ preventScroll: true });
  });
}

let bannerField = null;

export function renderRetro(view, { head, isStale, token, navigate, report, onLeave }) {
  const banner = el('canvas', { class: 'retro-field', attrs: { 'aria-hidden': 'true' } });
  view.append(banner);
  // La page prend toute la largeur : le panneau latéral est replié tant qu'on y est.
  document.body.classList.add('is-retro');
  onLeave(() => document.body.classList.remove('is-retro'));
  try {
    const field = createThermal(banner, { still: reducedMotion(), ...BANNER_FIELD });
    bannerField = field;
    if (field) {
      onLeave(() => {
        field.stop();
        if (bannerField === field) bannerField = null;
      });
    }
  } catch (error) {
    log(`rétrospective : bandeau animé indisponible (${error.message})`);
  }
  head(view, { kind: 'Rétrospective', title: 'Ta musique en chiffres', meta: 'Tes classements calculés par Spotify, tes écoutes comptées par SpotiRust.' });
  const chips = RANGES.map((range) => el('button', { class: 'thumb-choice', text: range.label, attrs: { type: 'button' } }));
  const board = el('div', { class: 'retro-board' });
  const launch = el('button', { class: 'button retro-launch', attrs: { type: 'button', disabled: true } }, [icon('play', 14), el('span', { text: 'Lancer la rétrospective' })]);
  let asked = 0;
  let loaded = null;
  launch.addEventListener('click', () => loaded && openStory(loaded));

  // Les trois périodes sont lues une fois (six appels, gardés six heures) : changer d'onglet ne redemande rien à Spotify.
  const ranges = {};
  const loading = Promise.all(RANGES.map(async (range) => {
    const [artists, tracks] = await Promise.all([
      get('/v1/me/top/artists', { limit: TOP_LIMIT, time_range: range.id }),
      get('/v1/me/top/tracks', { limit: TOP_LIMIT, time_range: range.id }),
    ]);
    ranges[range.id] = { artists: (artists?.items ?? []).filter(Boolean), tracks: (tracks?.items ?? []).filter(Boolean) };
    applyGenres(ranges[range.id].artists);
  }));

  async function show(range) {
    const request = ++asked;
    chips.forEach((chip, index) => chip.setAttribute('aria-pressed', String(RANGES[index] === range)));
    board.classList.add('is-loading');
    try {
      await loading;
      if (isStale(token) || request !== asked) return;
      loaded = { ...ranges[range.id], ranges, rangeLabel: range.label };
      launch.disabled = loaded.artists.length === 0 && loaded.tracks.length === 0;
      const nodes = rankings(loaded.artists, loaded.tracks, ranges, { navigate, report });
      board.replaceChildren(...(nodes.length ? nodes : [el('p', { class: 'empty', text: 'Pas encore assez d’écoutes sur cette période.' })]));
    } catch (error) {
      if (isStale(token) || request !== asked) return;
      log(`rétrospective : classements indisponibles (${error.status ?? error.name})`);
      board.replaceChildren(el('p', { class: 'empty', text: 'Classements indisponibles pour l’instant. Réessaie dans quelques minutes.' }));
    } finally {
      if (request === asked) board.classList.remove('is-loading');
    }
    // Les styles manquants arrivent après coup : la page est redessinée une fois qu'ils sont là.
    const gained = await fetchGenres(loaded?.artists.slice(0, GENRE_ARTISTS) ?? [], () => isStale(token) || request !== asked);
    if (gained && !isStale(token) && request === asked) await show(range);
  }

  chips.forEach((chip, index) => chip.addEventListener('click', () => show(RANGES[index])));
  view.append(
    el('div', { class: 'retro-toolbar' }, [launch, el('div', { class: 'thumb-row retro-ranges', attrs: { role: 'group', 'aria-label': 'Période' } }, chips)]),
    board,
    localSection(),
    importSection(report),
  );
  return show(RANGES.find((range) => range.id === DEFAULT_RANGE));
}
