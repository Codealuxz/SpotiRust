import { el, hdCoversEnabled, setHdCovers } from './dom.js';
import { icon } from './icons.js';
import * as player from './player.js';
import { outputPauseEnabled, setOutputPause } from './output-pause.js';
import { mediaPauseEnabled, setMediaPause } from './media-pause.js';
import { outputEqEnabled, setOutputEq, knownOutputs, outputCurve, setOutputCurve, onOutputEq, refreshOutputs } from './output-eq.js';
import { autoUpdateEnabled, setAutoUpdate, checkForUpdate, installUpdate } from './update.js';
import { accountSyncEnabled, setAccountSync } from './account-sync.js';
import { exportSettings, importSettings } from './settings-backup.js';
import { BAND_COUNTS, RANGES, EQ_PRESETS, PRESETS, subscribe, update, setBandGain, setBandCount, applyEqPreset, applyPreset, reset, generateMix, describe, setPlaying, retryAudio, onLevels, listMixes, canSaveMix, saveMix, overwriteMix, removeMix, applyMix, getKaraoke, onKaraoke, downloadKaraoke, getSettings, listEqPresets, canSaveEqPreset, saveEqPreset, removeEqPreset, eqPresetCurve, NORMALIZE_LEVELS, getNormalize, setNormalize, QUALITY_LEVELS, getQuality, setQuality, compareOriginal } from './fx.js';
import { ACCENTS, BASES, CUSTOM_BASE, readTheme, writeTheme } from './theme.js';
import { BACKDROPS, BACKDROP_COVER, TEXT_SIZES, STAGE_RANGES, readStagePrefs, writeStagePrefs, resetStagePrefs } from './stage-prefs.js';
import { readToastPrefs, writeToastPrefs, previewToast } from './toast.js';
import { HAPTIC_STRENGTHS, MUSIC_DETAILS, MUSIC_DELAY, MUSIC_POWER, readHapticPrefs, writeHapticPrefs, previewHaptic } from './haptics.js';
import { openDialog, openMenu, notify } from './menu.js';
import { request, send } from './bridge.js';
import { writeClipboard } from './actions.js';
import { IS_LINUX, IS_MAC, THIS_DEVICE } from './platform.js';
import { listPlugins, onPluginsChange, setPluginEnabled, setPluginParam, resetPluginParams, pluginsFolder, pluginSettingsPages, openPluginsSettings, setPluginOrder, storeList, storeInstall, storeRemove, openPluginGuide, openPluginAuthor } from './plugins.js';
import { listenbrainzState, askListenbrainzLink, logoutListenbrainz, readListenbrainzPrefs, writeListenbrainzPrefs, syncListenbrainz, forgetListenbrainzHistory, listenbrainzHistorySize, listenbrainzSyncedAt, problemText, lovedStats, listenbrainzRecommendations, openListenbrainzPlaylist } from './listenbrainz.js';
import { readDeskPrefs, writeDeskPrefs, GLOBAL_SHORTCUTS, GLOBAL_PREFIX } from './desk.js';
import { SHORTCUTS, FIXED_SHORTCUTS, comboOf, comboFor, keysOf, assign, clear as clearShortcut, resetAll, isCustom } from './shortcuts.js';

const NO_EFFECT = 'Aucun effet';
const NBSP = ' ';
const MINUS = '−';
const KILO = 1000;
const MS_PER_SECOND = 1000;
const PERCENT = 100;
const PANEL_LEAVE_MS = 220;
const GAIN = RANGES.gain;
const EQ_STEP_DB = 0.5;
const EQ_PAGE_DB = 3;
const EQ_FLAT_ID = 'flat';
const EQ_KEY_STEPS = { ArrowUp: EQ_STEP_DB, ArrowRight: EQ_STEP_DB, ArrowDown: -EQ_STEP_DB, ArrowLeft: -EQ_STEP_DB, PageUp: EQ_PAGE_DB, PageDown: -EQ_PAGE_DB };
const NEUTRAL_KEYS = ['Delete', 'Backspace'];
const SPEED_KEY = 'rate';
const EFFECT_KEYS = Object.keys(RANGES).filter((key) => key !== 'gain');
const PANEL_KNOBS = [SPEED_KEY, 'bass', 'reverb'];
const SPEED_STEPS = [0.75, 1, 1.25, 1.5];
const MODULES = [
  { title: 'Graves', hint: 'Renforce le bas du spectre.', iconName: 'speaker', keys: ['bass'] },
  { title: 'Filtre', hint: 'Étouffe les aigus, façon son lointain.', iconName: 'sliders', keys: ['lowpass'] },
  { title: 'Réverbération', hint: 'Place le son dans une salle.', iconName: 'disc', keys: ['reverb', 'reverbSize'] },
  { title: 'Écho', hint: 'Répète le son après un délai.', iconName: 'repeat', keys: ['echo', 'echoTime'] },
  { title: '8D', hint: 'Fait tourner le son autour de toi. À écouter au casque.', iconName: 'refresh', keys: ['pan8d', 'pan8dPeriod'] },
  { title: 'Punch', hint: 'Compresseur qui fait claquer les kicks et resserre les graves.', iconName: 'speaker', keys: ['punch'] },
  { title: 'Largeur stéréo', hint: 'À gauche, le son se resserre jusqu’au mono. À droite, il s’élargit autour de toi.', iconName: 'mix', keys: ['width'] },
  { title: 'Karaoké', hint: 'Une IA sépare la voix des instruments et la retire. Le son prend environ une seconde de retard.', iconName: 'lyrics', keys: ['karaoke'] },
  { title: 'Lo-fi', hint: 'Son granuleux et numérique, façon vieille console 8-bit.', iconName: 'mixer', keys: ['lofi'] },
  { title: 'Vinyle', hint: 'Craquements, souffle et son adouci, comme un vieux disque.', iconName: 'disc', keys: ['vinyl'] },
];
const SLIDER_KEY_STEPS = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 };
const TITLE = 'Effets audio';
const PITCH_LABEL = 'Garder la hauteur';
const PITCH_HINT = 'Activé, seule la vitesse change. Désactivé, la hauteur suit la vitesse, façon slowed ou nightcore.';
const METERS_LABEL = 'Jauges réelles';
const METERS_HINT = 'Les barres de lecture suivent le vrai son (graves, médiums, aigus). Garde le moteur audio actif, même sans effet.';
const PROCESSING_LABEL = 'Traitement audio';
const PROCESSING_HINT = 'Coupé, le moteur ne capte plus rien : graves, réverb, écho, 8D, filtre et égaliseur restent enregistrés mais inactifs. La vitesse et la hauteur continuent de marcher.';
const BLOCKED_FLAG = 'Indisponible';
const BLOCKED_TEXTS = {
  denied: IS_LINUX
    ? {
        short: 'Le son de SpotiRust n’a pas pu être capté : la musique joue normalement, seule la vitesse agit.',
        notice: 'Le moteur n’entend pas le son de SpotiRust : la musique joue normalement, sans effets. Relance l’app ; si rien ne change, joins le journal (lance spotirust dans un terminal) à ton signalement.',
      }
    : {
        short: 'macOS n’a pas autorisé la capture du son : la musique joue normalement, seule la vitesse agit.',
        notice: 'SpotiRust n’a pas reçu l’autorisation de capter son propre son : la musique joue normalement, sans effets. Clique sur Autoriser pour que macOS te repose la question.',
      },
  unsupported: IS_LINUX
    ? {
        short: 'Les effets sonores demandent PulseAudio ou PipeWire et le paquet pulseaudio-utils : seule la vitesse agit.',
        notice: 'Les effets sonores demandent PulseAudio, ou PipeWire avec pipewire-pulse, et le paquet pulseaudio-utils (commandes pactl, parec et pacat). La vitesse et la hauteur fonctionnent, pas les graves, la réverb, l’écho, le 8D, le filtre ni l’égaliseur.',
      }
    : IS_MAC
    ? {
        short: 'Les effets sonores demandent macOS 14.2 ou plus récent : seule la vitesse agit.',
        notice: 'Les effets sonores demandent macOS 14.2 ou plus récent. La vitesse et la hauteur fonctionnent, pas les graves, la réverb, l’écho, le 8D, le filtre ni l’égaliseur.',
      }
    : {
        short: 'Les effets sonores demandent Windows 10 (version 2004) ou plus récent : seule la vitesse agit.',
        notice: 'Les effets sonores demandent Windows 10 (version 2004) ou plus récent. La vitesse et la hauteur fonctionnent, pas les graves, la réverb, l’écho, le 8D, le filtre ni l’égaliseur.',
      },
};
const STATUS_UNLINKED = 'Lance un titre pour activer les effets';
const STATUS_TEXTS = {
  idle: 'Lecteur relié, le moteur audio démarrera au premier effet',
  probing: 'Démarrage du moteur audio… macOS peut te demander une autorisation',
  ok: 'Moteur audio actif',
  error: 'Le moteur audio a échoué, les effets sonores sont coupés',
};
// Les aigus portent bien moins d'énergie que les graves : chaque bande a son propre gain d'affichage.
const METER_BOOSTS = [2.2, 3.6, 7];
const METER_FLOOR = 0.14;
const METER_TARGETS = '.is-current .bars, .side-device.is-active .bars';


const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const compact = (value, digits) => String(Number(value.toFixed(digits))).replace('.', ',');
const formatRate = (value) => `${value.toFixed(2).replace('.', ',')}×`;
const formatDecibels = (value) => `${signed(value)}${NBSP}dB`;
const formatPercent = (value) => `${Math.round(value * PERCENT)}${NBSP}%`;
const formatWidth = (value) => (value === 0 ? 'Normal' : value <= -1 ? 'Mono' : `${value > 0 ? '+' : '−'}${Math.round(Math.abs(value) * PERCENT)}${NBSP}%`);
const formatBalance = (value) => (value === 0 ? 'Centre' : `${Math.round(Math.abs(value) * PERCENT)}${NBSP}% ${value < 0 ? 'à gauche' : 'à droite'}`);
const formatSeconds = (value) => `${compact(value, 1)}${NBSP}s`;
const formatMilliseconds = (value) => `${Math.round(value * MS_PER_SECOND)}${NBSP}ms`;
const formatFrequency = (hertz) => (hertz >= KILO ? `${compact(hertz / KILO, 1)}${NBSP}kHz` : `${hertz}${NBSP}Hz`);
const isBlocked = (status) => status.audio === 'blocked';
const blockedTexts = (status) => BLOCKED_TEXTS[status.reason] ?? BLOCKED_TEXTS.denied;
// Le résumé du moteur sépare valeur et unité par une espace simple : on la rend insécable pour l'affichage.
const summarize = () => describe().replace(/ (%|dB)/g, `${NBSP}$1`);

function signed(value) {
  if (value > 0) return `+${compact(value, 1)}`;
  if (value < 0) return `${MINUS}${compact(-value, 1)}`;
  return '0';
}

// « tag » : nom court repris dans le résumé d'un préréglage ; absent pour les réglages secondaires.
const KNOBS = {
  rate: { label: 'Vitesse', step: 0.01, format: formatRate, tag: '' },
  bass: { label: 'Graves', step: 0.5, format: formatDecibels, tag: 'graves' },
  reverb: { label: 'Réverb', step: 0.01, format: formatPercent, tag: 'réverb' },
  reverbSize: { label: 'Taille', ariaLabel: 'Taille de la réverb', step: 0.1, format: formatSeconds },
  echo: { label: 'Écho', step: 0.01, format: formatPercent, tag: 'écho' },
  echoTime: { label: 'Délai', ariaLabel: 'Délai de l’écho', step: 0.01, format: formatMilliseconds },
  pan8d: { label: '8D', step: 0.01, format: formatPercent, tag: '8D' },
  pan8dPeriod: { label: 'Tour', ariaLabel: 'Durée d’un tour 8D', step: 0.5, format: formatSeconds },
  lowpass: { label: 'Filtre', step: 0.01, format: formatPercent, tag: 'filtre' },
  punch: { label: 'Punch', step: 0.01, format: formatPercent, tag: 'punch' },
  karaoke: { label: 'Voix retirée', ariaLabel: 'Karaoké', step: 0.01, format: formatPercent, tag: 'karaoké' },
  lofi: { label: 'Écrasement', ariaLabel: 'Lo-fi', step: 0.01, format: formatPercent, tag: 'lo-fi' },
  width: { label: 'Largeur', ariaLabel: 'Largeur stéréo', step: 0.01, format: formatWidth, tag: 'largeur' },
  vinyl: { label: 'Grain', ariaLabel: 'Grain du vinyle', step: 0.01, format: formatPercent, tag: 'vinyle' },
  balance: { label: 'Balance', ariaLabel: 'Balance gauche-droite', step: 0.01, format: formatBalance },
};

function pressable(className, children, onPress, attrs = {}) {
  const node = el('button', { class: className, attrs: { type: 'button', ...attrs } }, children);
  node.addEventListener('click', () => {
    if (node.getAttribute('aria-disabled') !== 'true') onPress();
  });
  return node;
}

function setLocked(nodes, locked) {
  for (const node of nodes) node.setAttribute('aria-disabled', String(locked));
}

function replay(node, className) {
  node.classList.remove(className);
  void node.offsetWidth;
  node.classList.add(className);
}

function combine(node, controls) {
  return {
    node,
    sync(settings, status) {
      for (const control of controls) control.sync(settings, status);
    },
  };
}

// Curseur horizontal dans le style de la barre de lecture : rail épais, repère vertical à la couleur d'accent.
function createSlider({ label, ariaLabel, min, max, neutral, step, format, onChange }) {
  const valueText = el('span', { class: 'dial-value' });
  const track = el('div', {
    class: neutral > min ? 'dial-track has-neutral' : 'dial-track',
    attrs: { role: 'slider', tabindex: '0', 'aria-label': ariaLabel ?? label, 'aria-valuemin': min, 'aria-valuemax': max, 'aria-disabled': 'false' },
  }, [el('span', { class: 'dial-fill' }), el('span', { class: 'dial-neutral' }), el('span', { class: 'dial-thumb' })]);
  const node = el('div', { class: 'dial' }, [el('div', { class: 'dial-head' }, [el('span', { class: 'dial-label', text: label }), valueText]), track]);
  const state = { value: null, dragging: false, disabled: false };
  const ratio = (value) => (value - min) / (max - min);
  track.style.setProperty('--dial-neutral', ratio(neutral).toFixed(4));

  function show(value) {
    state.value = value;
    track.style.setProperty('--dial-pos', ratio(value).toFixed(4));
    valueText.textContent = format(value);
    valueText.classList.toggle('is-set', value !== neutral);
    track.setAttribute('aria-valuenow', value);
    track.setAttribute('aria-valuetext', format(value));
  }

  function commit(raw) {
    const snapped = Number(clamp(Math.round(raw / step) * step, min, max).toFixed(4));
    if (snapped === state.value) return;
    show(snapped);
    onChange(snapped);
  }

  const valueAt = (event) => {
    const box = track.getBoundingClientRect();
    return box.width ? min + clamp((event.clientX - box.left) / box.width, 0, 1) * (max - min) : neutral;
  };
  const finish = () => {
    state.dragging = false;
    node.classList.remove('is-dragging');
  };
  track.addEventListener('pointerdown', (event) => {
    if (state.disabled || event.button !== 0) return;
    state.dragging = true;
    node.classList.add('is-dragging');
    track.setPointerCapture(event.pointerId);
    commit(valueAt(event));
  });
  track.addEventListener('pointermove', (event) => {
    if (state.dragging && !state.disabled) commit(valueAt(event));
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) track.addEventListener(name, finish);
  track.addEventListener('dblclick', () => {
    if (!state.disabled) commit(neutral);
  });
  track.addEventListener('keydown', (event) => {
    if (state.disabled || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key in SLIDER_KEY_STEPS) commit(state.value + SLIDER_KEY_STEPS[event.key] * step);
    else if (event.key === 'Home') commit(min);
    else if (event.key === 'End') commit(max);
    else if (NEUTRAL_KEYS.includes(event.key)) commit(neutral);
    else return;
    event.preventDefault();
  });

  return {
    node,
    set(value) {
      if (!state.dragging && value !== state.value) show(value);
    },
    setDisabled(disabled) {
      state.disabled = disabled;
      node.classList.toggle('is-disabled', disabled);
      track.setAttribute('aria-disabled', String(disabled));
    },
  };
}

function sliderControl(key) {
  const spec = KNOBS[key];
  const range = RANGES[key];
  const slider = createSlider({ label: spec.label, ariaLabel: spec.ariaLabel, min: range.min, max: range.max, neutral: range.neutral, step: spec.step, format: spec.format, onChange: (value) => update({ [key]: value }) });
  return {
    node: slider.node,
    sync(settings, status) {
      slider.set(settings[key]);
      slider.setDisabled(key !== SPEED_KEY && isBlocked(status));
    },
  };
}

function settingSwitch(key, label) {
  const node = pressable('fx-switch', [
    el('span', { class: 'fx-switch-track' }, [el('span', { class: 'fx-switch-thumb' })]),
    el('span', { class: 'fx-switch-label', text: label }),
  ], () => update({ [key]: node.getAttribute('aria-checked') !== 'true' }), { role: 'switch', 'aria-checked': 'false' });
  return {
    node,
    sync(settings) {
      node.setAttribute('aria-checked', String(settings[key]));
    },
  };
}

const pitchSwitch = () => settingSwitch('preservePitch', PITCH_LABEL);

function matchesPreset(settings, preset) {
  const pitch = preset.values.preservePitch ?? false;
  return settings.preservePitch === pitch && EFFECT_KEYS.every((key) => settings[key] === (preset.values[key] ?? RANGES[key].neutral));
}

function presetSummary(values) {
  const parts = Object.keys(KNOBS)
    .filter((key) => key in values && KNOBS[key].tag !== undefined)
    .map((key) => `${KNOBS[key].tag}${NBSP}${KNOBS[key].format(values[key])}`.trim());
  return parts.length ? parts.join(' · ') : NO_EFFECT;
}

function summaryLine(className) {
  const node = el('p', { class: className, attrs: { 'aria-live': 'polite' } });
  return {
    node,
    sync() {
      const text = summarize();
      if (node.textContent !== text) node.textContent = text;
    },
  };
}

function resetButton(className, children) {
  return pressable(className, children, reset, { title: 'Tout réinitialiser', 'aria-label': 'Tout réinitialiser' });
}

/* Panneau flottant */

const QUICK_STORAGE_KEY = 'spotirust.fx-quick';
// Le karaoké reste sur sa carte : il demande une confirmation et un téléchargement qu'un curseur rapide sauterait.
const QUICK_EXCLUDED = new Set(['karaoke']);
const QUICK_MAX = 8;

function readQuick() {
  try {
    const stored = JSON.parse(localStorage.getItem(QUICK_STORAGE_KEY) ?? 'null');
    const keys = Array.isArray(stored?.keys) ? stored.keys.filter((key) => key in KNOBS && !QUICK_EXCLUDED.has(key)) : null;
    return { keys: keys?.length ? [...new Set(keys)].slice(0, QUICK_MAX) : [...PANEL_KNOBS], columns: stored?.columns === 2 ? 2 : 1 };
  } catch {
    return { keys: [...PANEL_KNOBS], columns: 1 };
  }
}

function writeQuick(quick) {
  localStorage.setItem(QUICK_STORAGE_KEY, JSON.stringify(quick));
}

function buildPanel(openSettings) {
  const quick = readQuick();
  let editing = false;
  let knobs = [];
  let last = null;
  const blockedNote = el('p', { class: 'fx-panel-blocked' });
  const link = pressable('link fx-panel-link', [el('span', { text: 'Tous les réglages' }), icon('chevron', 14)], openSettings);
  const grid = el('div', { class: 'fx-panel-knobs' });
  const adder = el('div', { class: 'fx-quick-add', attrs: { role: 'group', 'aria-label': 'Ajouter un effet' } });
  const layoutButtons = [1, 2].map((columns) => pressable('fx-chip', [document.createTextNode(columns === 1 ? '1 colonne' : '2 colonnes')], () => {
    quick.columns = columns;
    save();
  }, { 'aria-pressed': 'false' }));
  const editor = el('div', { class: 'fx-quick-editor' }, [
    el('span', { class: 'fx-quick-heading', text: 'Disposition' }),
    el('div', { class: 'fx-chips', attrs: { role: 'group', 'aria-label': 'Disposition' } }, layoutButtons),
    el('span', { class: 'fx-quick-heading', text: 'Ajouter' }),
    adder,
  ]);
  const edit = pressable('fx-icon-button fx-quick-edit', [icon('edit', 15)], () => {
    editing = !editing;
    render();
  }, { 'aria-label': 'Modifier les effets rapides', title: 'Modifier les effets rapides', 'aria-pressed': 'false' });
  const node = el('div', { class: 'fx-panel', attrs: { role: 'dialog', 'aria-label': TITLE, tabindex: '-1' } }, [
    el('div', { class: 'fx-panel-head' }, [el('span', { class: 'fx-panel-title', text: 'Effets' }), el('span', { class: 'fx-panel-tools' }, [edit, resetButton('fx-icon-button fx-reset', [icon('reset', 15)])])]),
    grid,
    editor,
    el('div', { class: 'fx-panel-foot' }, [blockedNote, el('div', { class: 'fx-panel-foot-row' }, [link, mixPicker(openSettings)])]),
  ]);

  function save() {
    writeQuick(quick);
    render();
  }

  function knobCard(key) {
    const control = sliderControl(key);
    const remove = pressable('fx-quick-remove', [icon('close', 12)], () => {
      quick.keys = quick.keys.filter((name) => name !== key);
      save();
    }, { 'aria-label': `Retirer ${KNOBS[key].ariaLabel ?? KNOBS[key].label}`, title: 'Retirer' });
    // Le dernier curseur reste : un panneau vide ne servirait à rien.
    if (quick.keys.length <= 1) remove.setAttribute('aria-disabled', 'true');
    return { node: el('div', { class: 'fx-quick-item' }, [control.node, remove]), sync: control.sync };
  }

  function render() {
    knobs = quick.keys.map(knobCard);
    grid.replaceChildren(...knobs.map((knob) => knob.node));
    grid.classList.toggle('is-two', quick.columns === 2);
    grid.classList.toggle('is-odd', quick.keys.length % 2 === 1);
    node.classList.toggle('is-editing', editing);
    node.classList.toggle('is-wide', quick.columns === 2);
    edit.setAttribute('aria-pressed', String(editing));
    layoutButtons.forEach((button, index) => button.setAttribute('aria-pressed', String(quick.columns === index + 1)));
    const missing = Object.keys(KNOBS).filter((key) => !quick.keys.includes(key) && !QUICK_EXCLUDED.has(key));
    const full = quick.keys.length >= QUICK_MAX;
    adder.replaceChildren(...missing.map((key) => {
      const chip = pressable('fx-chip fx-quick-chip', [icon('plus', 12), document.createTextNode(KNOBS[key].ariaLabel ?? KNOBS[key].label)], () => {
        quick.keys = [...quick.keys, key];
        save();
      });
      if (full) chip.setAttribute('aria-disabled', 'true');
      return chip;
    }));
    if (last) for (const knob of knobs) knob.sync(...last);
  }

  render();
  return {
    node,
    sync(settings, status) {
      last = [settings, status];
      for (const knob of knobs) knob.sync(settings, status);
      blockedNote.hidden = !isBlocked(status);
      blockedNote.textContent = blockedTexts(status).short;
    },
  };
}

function createPanelController(button, onOpenSettings) {
  let current = null;

  function close({ refocus = false } = {}) {
    if (!current) return;
    const { node, release } = current;
    current = null;
    release();
    button.setAttribute('aria-expanded', 'false');
    button.classList.remove('is-open');
    if (refocus || node.contains(document.activeElement)) button.focus({ preventScroll: true });
    node.classList.remove('is-open');
    setTimeout(() => node.remove(), PANEL_LEAVE_MS);
  }

  function watchDismissal(node) {
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      close({ refocus: true });
    };
    const onPointer = (event) => {
      // Le menu des mix s'ouvre hors du panneau : y choisir un mix ne doit pas le fermer.
      if (!node.contains(event.target) && !button.contains(event.target) && !event.target.closest?.('[role="menu"]')) close();
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPointer, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPointer, true);
    };
  }

  function open() {
    const panel = buildPanel(() => {
      close({ refocus: true });
      onOpenSettings?.();
    });
    document.body.append(panel.node);
    const unsubscribe = subscribe(panel.sync);
    const unwatch = watchDismissal(panel.node);
    current = { node: panel.node, release: () => { unsubscribe(); unwatch(); } };
    button.setAttribute('aria-expanded', 'true');
    button.classList.add('is-open');
    void panel.node.offsetWidth;
    panel.node.classList.add('is-open');
    panel.node.focus({ preventScroll: true });
  }

  return { close, toggle: () => (current ? close({ refocus: true }) : open()) };
}

function trackActivity(button, panel) {
  let wasMounted = false;
  const stop = subscribe(() => {
    // Le bouton n'a pas de cycle de vie explicite : retiré du document (déconnexion), il se désabonne seul.
    if (wasMounted && !button.isConnected) {
      panel.close();
      stop();
      return;
    }
    wasMounted = wasMounted || button.isConnected;
    const summary = summarize();
    const label = summary === NO_EFFECT ? TITLE : `${TITLE} : ${summary}`;
    button.classList.toggle('is-active', summary !== NO_EFFECT);
    button.title = label;
    button.setAttribute('aria-label', label);
  });
}

export function createEffectsButton({ onOpenSettings } = {}) {
  const button = el('button', {
    class: 'control fx-button',
    attrs: { type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' },
  }, [icon('mixer', 17), el('span', { class: 'fx-button-dot' })]);
  const panel = createPanelController(button, onOpenSettings);
  button.addEventListener('click', panel.toggle);
  trackActivity(button, panel);
  return button;
}

/* Égaliseur */

function attachBandDrag(band, commit) {
  const { node, slider, state } = band;
  const gainAt = (event) => {
    const box = slider.getBoundingClientRect();
    const half = box.height / 2;
    return half ? ((box.top + half - event.clientY) / half) * GAIN.max : 0;
  };
  const finish = () => {
    state.dragging = false;
    node.classList.remove('is-dragging');
  };
  slider.addEventListener('pointerdown', (event) => {
    if (state.disabled || event.button !== 0) return;
    state.dragging = true;
    node.classList.add('is-dragging');
    slider.setPointerCapture(event.pointerId);
    commit(gainAt(event));
  });
  slider.addEventListener('pointermove', (event) => {
    if (state.dragging && !state.disabled) commit(gainAt(event));
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) slider.addEventListener(name, finish);
  slider.addEventListener('dblclick', () => {
    if (!state.disabled) commit(GAIN.neutral);
  });
}

function attachBandKeys(band, commit) {
  band.slider.addEventListener('keydown', (event) => {
    if (band.state.disabled || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key in EQ_KEY_STEPS) commit(band.state.gain + EQ_KEY_STEPS[event.key]);
    else if (event.key === 'Home') commit(GAIN.min);
    else if (event.key === 'End') commit(GAIN.max);
    else if (NEUTRAL_KEYS.includes(event.key)) commit(GAIN.neutral);
    else return;
    event.preventDefault();
  });
}

function createBand(index, frequency) {
  const label = formatFrequency(frequency);
  const valueText = el('span', { class: 'eq-value' });
  const slider = el('div', {
    class: 'eq-slider',
    attrs: { role: 'slider', tabindex: '0', 'aria-label': `Bande ${label}`, 'aria-orientation': 'vertical', 'aria-valuemin': GAIN.min, 'aria-valuemax': GAIN.max, 'aria-disabled': 'false' },
  }, [el('span', { class: 'eq-rail' }), el('span', { class: 'eq-fill' }), el('span', { class: 'eq-thumb' })]);
  const node = el('div', { class: 'eq-band' }, [valueText, slider, el('span', { class: 'eq-frequency', text: label })]);
  node.style.setProperty('--i', index);
  const band = { node, slider, state: { gain: null, dragging: false, disabled: false } };

  function show(gain) {
    band.state.gain = gain;
    slider.style.setProperty('--eq-level', gain / GAIN.max);
    valueText.textContent = signed(gain);
    valueText.classList.toggle('is-set', gain !== GAIN.neutral);
    slider.setAttribute('aria-valuenow', gain);
    slider.setAttribute('aria-valuetext', formatDecibels(gain));
  }

  function commit(gain) {
    const snapped = clamp(Math.round(gain / EQ_STEP_DB) * EQ_STEP_DB, GAIN.min, GAIN.max);
    if (snapped === band.state.gain) return;
    show(snapped);
    setBandGain(index, snapped);
  }

  attachBandDrag(band, commit);
  attachBandKeys(band, commit);
  return {
    node,
    set(gain) {
      if (!band.state.dragging && gain !== band.state.gain) show(gain);
    },
    setDisabled(disabled) {
      band.state.disabled = disabled;
      slider.setAttribute('aria-disabled', String(disabled));
    },
  };
}

function bandCountSelector() {
  const buttons = BAND_COUNTS.map((count) => pressable('fx-segment', [document.createTextNode(String(count))], () => setBandCount(count), { 'aria-pressed': 'false', 'aria-label': `${count} bandes` }));
  const node = el('div', { class: 'fx-segmented', attrs: { role: 'group', 'aria-label': 'Nombre de bandes' } }, [el('span', { class: 'fx-segmented-thumb' }), ...buttons]);
  node.style.setProperty('--fx-segments', BAND_COUNTS.length);
  return {
    node,
    buttons,
    sync(settings) {
      const active = BAND_COUNTS.indexOf(settings.bandCount);
      node.style.setProperty('--fx-segment', active);
      buttons.forEach((button, index) => button.setAttribute('aria-pressed', String(index === active)));
    },
  };
}

function buildGraph(bandsNode) {
  const axis = el('div', { class: 'eq-axis', attrs: { 'aria-hidden': 'true' } }, [
    el('span', { text: signed(GAIN.max) }),
    el('span', { text: `0${NBSP}dB` }),
    el('span', { text: signed(GAIN.min) }),
  ]);
  const lines = el('div', { class: 'eq-lines', attrs: { 'aria-hidden': 'true' } }, [el('i'), el('i', { class: 'eq-zero' }), el('i')]);
  return el('div', { class: 'eq' }, [axis, el('div', { class: 'eq-plot' }, [lines, bandsNode])]);
}

function equalizerSection() {
  const bandsNode = el('div', { class: 'eq-bands' });
  const counts = bandCountSelector();
  const flatten = pressable('fx-ghost', [document.createTextNode('Remettre à plat')], () => applyEqPreset(EQ_FLAT_ID));
  const presets = EQ_PRESETS.map((preset) => pressable('fx-chip', [document.createTextNode(preset.name)], () => applyEqPreset(preset.id)));
  const saveCurve = pressable('fx-chip fx-eq-save', [icon('plus', 12), document.createTextNode('Enregistrer')], askEqName);
  const mine = el('div', { class: 'fx-chips fx-eq-mine', attrs: { role: 'group', 'aria-label': 'Mes courbes' } });
  let shownMine = null;
  let mineButtons = [];
  const lockable = [...counts.buttons, flatten, ...presets, saveCurve];
  let bands = [];

  function renderMine() {
    const list = listEqPresets();
    const signature = JSON.stringify(list);
    if (signature === shownMine) return;
    shownMine = signature;
    mineButtons = list.map((preset) => {
      const apply = pressable('fx-chip fx-eq-chip', [document.createTextNode(preset.name)], () => applyEqPreset(preset.id));
      const remove = pressable('fx-eq-remove', [icon('close', 11)], async () => {
        const confirmed = await openDialog({ title: `Supprimer « ${preset.name} » ?`, message: 'La courbe enregistrée disparaît. Les mix qui l’utilisent gardent leur propre copie.', confirmLabel: 'Supprimer', danger: true });
        if (confirmed) removeEqPreset(preset.id);
      }, { 'aria-label': `Supprimer la courbe ${preset.name}`, title: 'Supprimer' });
      return { node: el('span', { class: 'fx-eq-mine-item' }, [apply, remove]), buttons: [apply, remove] };
    });
    mine.replaceChildren(...mineButtons.map((item) => item.node), saveCurve);
  }

  function rebuild(frequencies) {
    bands = frequencies.map((frequency, index) => createBand(index, frequency));
    bandsNode.replaceChildren(...bands.map((band) => band.node));
  }

  const node = section('Égaliseur', [
    el('div', { class: 'eq-toolbar' }, [counts.node, el('span', { class: 'eq-toolbar-label', text: 'bandes' }), flatten]),
    buildGraph(bandsNode),
    el('div', { class: 'fx-chips', attrs: { role: 'group', 'aria-label': 'Courbes d’égaliseur' } }, presets),
    el('span', { class: 'fx-quick-heading', text: 'Mes courbes' }),
    mine,
  ], { audio: true });

  return {
    node,
    sync(settings, status) {
      const blocked = isBlocked(status);
      if (bands.length !== settings.bandCount) rebuild(settings.frequencies);
      bands.forEach((band, index) => {
        band.set(settings.gains[index]);
        band.setDisabled(blocked);
      });
      counts.sync(settings);
      renderMine();
      setLocked([...lockable, ...mineButtons.flatMap((item) => item.buttons)], blocked);
      node.classList.toggle('is-blocked', blocked);
    },
  };
}

/* Vue Paramètres */

function section(title, children, { audio = false, hint = null, className = '' } = {}) {
  const head = el('div', { class: 'settings-section-head' }, [
    el('h2', { class: 'section-title', text: title }),
    audio ? el('span', { class: 'settings-flag', text: BLOCKED_FLAG }) : null,
  ]);
  return el('section', { class: `settings-section ${className}`.trim() }, [head, hint ? el('p', { class: 'settings-hint', text: hint }) : null, ...children]);
}

function switchRow(control, hint) {
  return el('div', { class: 'switch-row' }, [control.node, el('p', { class: 'settings-hint', text: hint })]);
}

function playbackPage() {
  const speed = sliderControl(SPEED_KEY);
  const pitch = pitchSwitch();
  const processing = settingSwitch('engine', PROCESSING_LABEL);
  const meters = settingSwitch('meters', METERS_LABEL);
  const steps = SPEED_STEPS.map((rate) => pressable('fx-chip', [document.createTextNode(formatRate(rate))], () => update({ rate }), { 'aria-pressed': 'false' }));
  const quick = {
    sync(settings) {
      steps.forEach((button, index) => button.setAttribute('aria-pressed', String(settings.rate === SPEED_STEPS[index])));
    },
  };
  const speedCard = section('Vitesse', [speed.node, el('div', { class: 'fx-chips', attrs: { role: 'group', 'aria-label': 'Vitesses courantes' } }, steps)], { className: 'is-big-dial' });
  const optionsCard = section('Options', [switchRow(processing, PROCESSING_HINT), switchRow(pitch, PITCH_HINT), switchRow(meters, METERS_HINT)]);
  const fade = fadeControl();
  const outputPause = switchNode('Pause quand le son est coupé', () => {
    setOutputPause(!outputPauseEnabled());
    outputPause.setAttribute('aria-checked', String(outputPauseEnabled()));
  });
  outputPause.setAttribute('aria-checked', String(outputPauseEnabled()));
  const mediaPause = switchNode('Pause pendant un autre son', () => {
    setMediaPause(!mediaPauseEnabled());
    mediaPause.setAttribute('aria-checked', String(mediaPauseEnabled()));
  });
  mediaPause.setAttribute('aria-checked', String(mediaPauseEnabled()));
  const outputCard = section('Sortie audio', [
    switchRow({ node: outputPause }, 'Quand le volume de la sortie choisie tombe à zéro, la musique se met en pause, et elle reprend dès que tu remontes le son. Une pause faite à la main n’est jamais relancée.'),
    switchRow({ node: mediaPause }, 'Quand une vidéo ou un audio se lance dans un navigateur, un lecteur vidéo ou une messagerie (message vocal), la musique se met en pause, et elle reprend quelques secondes après la fin. Elle se coupe aussi pendant que tu parles au mode vocal de l’app Claude ou ChatGPT. Les appels et salons vocaux (Discord, Zoom) ne la coupent pas. Sur Mac, il faut macOS 14.4 ou plus récent.'),
  ]);
  const accountSync = switchNode('Synchroniser entre mes ordinateurs', () => {
    setAccountSync(!accountSyncEnabled());
    accountSync.setAttribute('aria-checked', String(accountSyncEnabled()));
  });
  accountSync.setAttribute('aria-checked', String(accountSyncEnabled()));
  const syncCard = section('Entre ordinateurs', [
    switchRow({ node: accountSync }, 'Sur chaque ordinateur relié au même compte Spotify, SpotiRust garde les mêmes réglages : vitesse, effets, aléatoire de chaque playlist, Mix et fondu. L’égaliseur, le mono et la balance restent propres à chaque machine. Les réglages passent par le serveur de SpotiRust, qui vérifie ton compte auprès de Spotify sans garder ton jeton.'),
  ]);
  const qualityPicker = choiceRow('Qualité du son', QUALITY_LEVELS, setQuality);
  const compare = compareButton();
  const qualityCard = section('Qualité du son', [qualityPicker.node, compare.node], {
    audio: true,
    hint: 'Rouvre les aigus et dégage le bas-médium que la compression de Spotify écrase, et ravive les harmoniques, à volume égal. C’est un embellissement du son capté, pas du lossless : l’information perdue à l’encodage ne revient pas. Passe par le moteur audio, qui doit être activé dans les options.',
  });
  const quality = {
    sync: (settings) => {
      qualityPicker.show(getQuality());
      compare.setReady(settings.engine && getQuality() !== 'normal');
    },
  };
  const levels = choiceRow('Normalisation du volume', NORMALIZE_LEVELS, setNormalize);
  const normalizeCard = section('Normaliser le volume', [levels.node], {
    audio: true,
    hint: 'Ramène chaque titre vers un même volume moyen, mesuré sur quelques secondes : les nuances d’un morceau restent intactes, seul l’écart d’un titre à l’autre se resserre. Passe par le moteur audio, qui doit être activé dans les options.',
  });
  const normalize = { sync: () => levels.show(getNormalize()) };
  const mono = settingSwitch('mono', 'Son mono');
  const balance = sliderControl('balance');
  const listeningCard = section('Écoute', [switchRow(mono, 'Les deux oreilles reçoivent tout le morceau : rien ne se perd avec un seul écouteur.'), balance.node], {
    audio: true,
    hint: 'Pour un seul écouteur ou une oreille qui entend moins bien. Ces réglages ne font partie d’aucun mix et passent par le moteur audio, qui doit être activé dans les options.',
  });
  return combine(el('div', { class: 'settings-stack' }, [speedCard, fade.node, optionsCard, qualityCard, normalizeCard, listeningCard, outputCard, syncCard]), [speed, processing, pitch, meters, quick, fade, quality, normalize, mono, balance]);
}

const sameCurve = (first, second) => JSON.stringify(first ?? []) === JSON.stringify(second ?? []);

function curveName(curve) {
  if (!curve) return 'Pas encore réglée';
  if (curve.length === 0) return 'Plate';
  const preset = [...EQ_PRESETS, ...listEqPresets()].find((entry) => sameCurve(eqPresetCurve(entry.id), curve));
  return preset ? preset.name : 'Courbe personnalisée';
}

function outputEqSection() {
  const toggle = switchNode('Une courbe par sortie', () => setOutputEq(!outputEqEnabled()));
  const list = el('div', { class: 'output-eq-list', attrs: { role: 'list' } });
  const empty = el('p', { class: 'settings-hint', text: 'Aucune sortie audio trouvée.' });

  function curveMenu(anchor, output) {
    const mine = listEqPresets();
    openMenu([
      { heading: output.name },
      ...EQ_PRESETS.map((preset) => ({ label: preset.name, onSelect: () => setOutputCurve(output.uid, eqPresetCurve(preset.id)) })),
      ...(mine.length ? [{ separator: true }, { heading: 'Mes courbes' }, ...mine.map((preset) => ({ label: preset.name, onSelect: () => setOutputCurve(output.uid, eqPresetCurve(preset.id)) }))] : []),
      ...(outputCurve(output.uid) ? [{ separator: true }, { label: 'Oublier la courbe', icon: 'close', onSelect: () => setOutputCurve(output.uid, null) }] : []),
    ], { label: `Courbe de ${output.name}`, anchor, below: true });
  }

  let shown = null;
  function render() {
    toggle.setAttribute('aria-checked', String(outputEqEnabled()));
    const outputs = knownOutputs();
    // Relevé toutes les deux secondes : la liste n'est refaite que si une sortie ou une courbe a changé.
    const signature = JSON.stringify(outputs.map((output) => [output.uid, output.name, output.current, outputCurve(output.uid)]));
    if (signature === shown) return;
    shown = signature;
    empty.hidden = outputs.length > 0;
    list.replaceChildren(...outputs.map((output, index) => {
      const pick = pressable('fx-chip', [document.createTextNode('Changer')], () => curveMenu(pick, output), { 'aria-haspopup': 'menu' });
      const row = el('div', { class: `output-eq-row${output.current ? ' is-current' : ''}`, attrs: { role: 'listitem' } }, [
        el('span', { class: 'output-eq-text' }, [
          el('span', { class: 'output-eq-name', text: output.name }),
          el('span', { class: 'output-eq-curve', text: `${curveName(outputCurve(output.uid))}${output.current ? ' · en cours' : ''}` }),
        ]),
        pick,
      ]);
      row.style.setProperty('--i', index);
      return row;
    }));
  }

  // La page peut être refaite à chaque ouverture des réglages : une liste qui a quitté l'écran cesse d'écouter.
  let seen = false;
  const stop = onOutputEq(() => {
    if (list.isConnected) {
      seen = true;
      render();
    } else if (seen) {
      stop();
    }
  });
  refreshOutputs();
  render();
  const node = section('Égaliseur par sortie', [
      switchRow({ node: toggle }, 'Activé, l’égaliseur retient la courbe réglée pendant qu’une sortie joue (casque, enceinte, haut-parleurs) et la remet dès que tu repasses sur elle. Une nouvelle sortie part de la courbe en cours.'),
      list,
      empty,
    ], { audio: true });
  return { node, sync: render };
}

const switchNode = (label, onToggle) => pressable('fx-switch', [
  el('span', { class: 'fx-switch-track' }, [el('span', { class: 'fx-switch-thumb' })]),
  el('span', { class: 'fx-switch-label', text: label }),
], onToggle, { role: 'switch', 'aria-checked': 'false' });

// Deux réglages séparés : le fondu classique, et le Mix (bouton de la barre de lecture) qui le remplace tant qu'il est actif.
function fadeControl() {
  const crossfade = switchNode('Fondu enchaîné', () => player.setCrossfade(!player.getState().crossfade));
  const crossLengths = choiceRow('Durée du fondu', player.CROSSFADE_LENGTHS, (id) => {
    player.setCrossfadeLength(id);
    show();
  });
  const paused = el('p', { class: 'settings-hint', text: 'En pause tant que le Mix est actif : il reprend dès que tu coupes le Mix.' });
  const mixToggle = switchNode('Mix', () => player.setMix(!player.getState().mix));
  const mixLengths = choiceRow('Durée des enchaînements du Mix', player.MIX_FADES, (id) => {
    player.setMixFade(id);
    show();
  });
  function show() {
    const { crossfade: fading, mix } = player.getState();
    crossfade.setAttribute('aria-checked', String(fading));
    crossLengths.show(player.getCrossfadeLength());
    setLocked([...crossLengths.node.children], !fading || mix);
    paused.hidden = !(fading && mix);
    mixToggle.setAttribute('aria-checked', String(mix));
    mixLengths.show(player.getMixFade());
    setLocked([...mixLengths.node.children], !mix);
  }
  const node = el('div', { class: 'settings-stack' }, [
    section('Fondu enchaîné', [switchRow({ node: crossfade }, 'Sur les toutes dernières secondes, le volume baisse et le titre suivant remonte aussitôt. Rien d’autre ne change : ni vitesse, ni tonalité, ni intro sautée.'), crossLengths.node, paused]),
    section('Mix', [switchRow({ node: mixToggle }, 'Enchaînements façon DJ : intro sautée, tempo calé, effets de transition. C’est le bouton Mix de la barre de lecture ; il remplace le fondu enchaîné tant qu’il est actif.'), mixLengths.node], { hint: 'Auto tire une durée différente à chaque titre.' }),
  ]);
  // Les Paramètres fermés, l'abonnement se défait : sinon il retient toutes leurs pages à chaque visite.
  let mounted = false;
  const stop = player.subscribe(() => {
    if (mounted && !node.isConnected) {
      stop?.();
      return;
    }
    mounted = mounted || node.isConnected;
    show();
  });
  return { node, sync: show };
}

/* Widgets de la page Effets : chaque carte se déplace par sa poignée, l'ordre est gardé. */
const LAYOUT_STORAGE_KEY = 'spotirust.fx-layout';
const WIDGET_MOVE_MS = 260;
const PLUGIN_WIDGET_PREFIX = 'plugin:';

function readLayout() {
  try {
    const stored = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((key) => typeof key === 'string') : [];
  } catch {
    return [];
  }
}

function widgetGrip(label) {
  return el('button', { class: 'widget-grip', attrs: { type: 'button', 'aria-label': `Déplacer ${label}`, title: 'Glisser pour déplacer' } }, [icon('grip', 15)]);
}

function asWidget(node, key, label) {
  node.dataset.widget = key;
  node.classList.add('fx-widget');
  node.querySelector('.settings-section-head')?.append(widgetGrip(label));
  return node;
}

// Les autres cartes glissent de leur ancienne place à la nouvelle (technique FLIP).
function moveAnimated(grid, change) {
  const before = new Map([...grid.children].map((child) => [child, child.getBoundingClientRect()]));
  change();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const child of grid.children) {
    const old = before.get(child);
    if (!old || child.classList.contains('is-dragging')) continue;
    const now = child.getBoundingClientRect();
    const dx = old.left - now.left;
    const dy = old.top - now.top;
    if (dx || dy) child.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: WIDGET_MOVE_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  }
}

function sortableWidgets(grid, onOrder) {
  const state = { dragging: null };
  const order = () => [...grid.querySelectorAll(':scope > [data-widget]')].map((node) => node.dataset.widget);

  function place(widget, target, after) {
    if (!target || target === widget) return;
    moveAnimated(grid, () => target[after ? 'after' : 'before'](widget));
  }

  // Positions de mise en page (offset*), insensibles aux animations en cours : sinon les cartes qui glissent
  // passent sous le curseur et la carte saisie fait des allers-retours.
  const spot = (node) => ({ left: node.offsetLeft, top: node.offsetTop, right: node.offsetLeft + node.offsetWidth, bottom: node.offsetTop + node.offsetHeight });

  grid.addEventListener('pointerdown', (event) => {
    const grip = event.target.closest('.widget-grip');
    if (!grip || event.button !== 0) return;
    const widget = grip.closest('[data-widget]');
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    const home = spot(widget);
    state.dragging = { widget, grip, startX: event.clientX, startY: event.clientY, left: home.left, top: home.top, x: event.clientX, y: event.clientY, frame: 0, lastTarget: null };
    widget.classList.add('is-dragging');
    grid.classList.add('is-sorting');
  });

  function step() {
    const drag = state.dragging;
    if (!drag) return;
    drag.frame = 0;
    const { widget } = drag;
    const box = grid.getBoundingClientRect();
    const x = drag.x - box.left + grid.scrollLeft;
    const y = drag.y - box.top + grid.scrollTop;
    const inside = (rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    if (drag.lastTarget && !inside(spot(drag.lastTarget))) drag.lastTarget = null;
    const target = [...grid.children].find((child) => child !== widget && child.dataset.widget && child !== drag.lastTarget && inside(spot(child)));
    if (target) {
      const children = [...grid.children];
      place(widget, target, children.indexOf(target) > children.indexOf(widget));
      drag.lastTarget = target;
    }
    const home = spot(widget);
    widget.style.transform = `translate(${drag.x - drag.startX + drag.left - home.left}px, ${drag.y - drag.startY + drag.top - home.top}px) scale(1.02)`;
  }

  grid.addEventListener('pointermove', (event) => {
    const drag = state.dragging;
    if (!drag) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    drag.frame ||= requestAnimationFrame(step);
  });

  function drop() {
    const drag = state.dragging;
    if (!drag) return;
    state.dragging = null;
    if (drag.frame) cancelAnimationFrame(drag.frame);
    const { widget } = drag;
    const from = widget.style.transform;
    widget.style.transform = '';
    widget.classList.remove('is-dragging');
    grid.classList.remove('is-sorting');
    if (from && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      widget.animate([{ transform: from }, { transform: 'none' }], { duration: WIDGET_MOVE_MS, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)' });
    }
    onOrder(order());
  }
  grid.addEventListener('pointerup', drop);
  grid.addEventListener('pointercancel', drop);

  grid.addEventListener('keydown', (event) => {
    const grip = event.target.closest('.widget-grip');
    if (!grip) return;
    const widget = grip.closest('[data-widget]');
    const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const siblings = [...grid.querySelectorAll(':scope > [data-widget]')];
    const target = siblings[siblings.indexOf(widget) + step];
    place(widget, target, step > 0);
    grip.focus();
    onOrder(order());
  });

  return { isDragging: () => state.dragging !== null };
}

function pluginWidget(plugin) {
  const params = plugin.effect.params.map((param, index) => {
    const control = pluginParamControl(plugin, param, index);
    return param.hint ? el('div', { class: 'plugin-param' }, [control, el('p', { class: 'settings-hint', text: param.hint })]) : control;
  });
  const node = section(plugin.name, params.length ? params : [el('p', { class: 'settings-hint', text: 'Cet effet n’a pas de réglage.' })], { audio: true, hint: plugin.description || null, className: 'fx-unit fx-plugin' });
  const head = node.querySelector('.settings-section-head');
  head.prepend(icon('sparkle', 17));
  return asWidget(node, `${PLUGIN_WIDGET_PREFIX}${plugin.id}`, plugin.name);
}

function effectsPage() {
  const speed = sliderControl(SPEED_KEY);
  const controls = [speed];
  const builtIn = MODULES.map(({ title, hint, iconName, keys }) => {
    if (keys.includes('karaoke')) {
      const card = karaokeCard({ title, hint, iconName });
      controls.push(card);
      return asWidget(card.node, `fx:${title}`, title);
    }
    const sliders = keys.map(sliderControl);
    controls.push(...sliders);
    const node = section(title, sliders.map((slider) => slider.node), { audio: true, hint, className: 'fx-unit' });
    node.querySelector('.settings-section-head').prepend(icon(iconName, 17));
    return asWidget(node, `fx:${title}`, title);
  });
  const grid = el('div', { class: 'settings-stack is-grid fx-widgets' });
  const addTile = pressable('fx-add-widget', [icon('plus', 18), el('span', { text: 'Ajouter des effets de plugins' })], openPluginsSettings);
  let lastStatus = null;
  let pendingPlugins = null;

  function arrange(widgets) {
    const layout = readLayout();
    const rank = (node) => {
      const index = layout.indexOf(node.dataset.widget);
      return index < 0 ? layout.length + widgets.indexOf(node) : index;
    };
    grid.replaceChildren(...[...widgets].sort((a, b) => rank(a) - rank(b)), addTile);
    if (lastStatus) paintBlocked(lastStatus);
  }

  function paintBlocked(status) {
    for (const node of grid.querySelectorAll('.fx-unit:not(.fx-karaoke)')) node.classList.toggle('is-blocked', isBlocked(status));
  }

  function pluginWidgets(plugins) {
    return plugins.filter((plugin) => plugin.enabled && plugin.effect && !plugin.error).map(pluginWidget);
  }

  const sortable = sortableWidgets(grid, (order) => {
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(order));
    setPluginOrder(order.filter((key) => key.startsWith(PLUGIN_WIDGET_PREFIX)).map((key) => key.slice(PLUGIN_WIDGET_PREFIX.length)));
  });

  function refreshPlugins(plugins) {
    if (sortable.isDragging()) {
      pendingPlugins = plugins;
      return;
    }
    pendingPlugins = null;
    arrange([...builtIn, ...pluginWidgets(plugins)]);
  }

  arrange([...builtIn, ...pluginWidgets(listPlugins())]);
  let shown = false;
  const stop = onPluginsChange((plugins) => {
    if (shown && !grid.isConnected) {
      stop();
      return;
    }
    refreshPlugins(plugins);
  });
  grid.addEventListener('pointerup', () => {
    if (pendingPlugins) refreshPlugins(pendingPlugins);
  });
  controls.push({
    sync: (settings, status) => {
      lastStatus = status;
      paintBlocked(status);
    },
  });
  const band = mixBand();
  controls.push(band);
  const speedBar = el('section', { class: 'settings-section fx-speed-bar' }, [speed.node]);
  const resetAll = resetButton('fx-ghost fx-reset', [icon('reset', 15), el('span', { text: 'Tout réinitialiser' })]);
  return {
    ...combine(el('div', { class: 'fx-effects' }, [speedBar, grid, band.node]), controls),
    headAction: resetAll,
    onShow() {
      shown = true;
    },
  };
}

const KARAOKE_COST = 'Le modèle tourne sur la carte graphique : compte environ 1,5 Go de mémoire en plus, un processeur plus chargé, et un son qui arrive avec une seconde de retard environ.';
const KARAOKE_SIZE = '67 Mo, une seule fois';
const KARAOKE_LOCKED = new Set(['missing', 'downloading', 'download_failed']);
// Le modèle peut mettre plusieurs secondes à se charger la première fois (compilation pour la puce).
const KARAOKE_START_TIMEOUT_MS = 20000;
const KARAOKE_FADE_MS = 120;
const KARAOKE_START_MARGIN_MS = 150;

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function waitKaraoke(test, timeout) {
  return new Promise((resolve) => {
    if (test(getKaraoke())) {
      resolve(getKaraoke());
      return;
    }
    const timer = setTimeout(() => {
      stop();
      resolve(getKaraoke());
    }, timeout);
    const stop = onKaraoke((next) => {
      if (!test(next)) return;
      clearTimeout(timer);
      stop();
      resolve(next);
    });
  });
}

/* Bascules du karaoké, d'où qu'elles viennent (carte, mix, préréglage) : la musique s'arrête le temps du changement. */

// Durée typique d'un chargement : sert à faire avancer le pourcentage avant que le modèle réponde.
const KARAOKE_EXPECTED_MS = 1500;
const KARAOKE_WAIT_SHARE = 90;
const loading = { active: false, progress: 0 };
const loadingListeners = new Set();
let karaokeFlow = false;
let karaokeBefore = null;

function showLoading(progress) {
  loading.active = progress !== null;
  loading.progress = progress ?? 0;
  for (const listener of loadingListeners) listener({ ...loading });
}

function onLoading(listener) {
  loadingListeners.add(listener);
  listener({ ...loading });
  return () => loadingListeners.delete(listener);
}

// Le pourcentage est estimé tant que le modèle charge ; une fois prêt, il finit sur la durée du retard à prendre.
async function startKaraoke() {
  karaokeFlow = true;
  const began = performance.now();
  showLoading(0);
  const timer = setInterval(() => {
    const elapsed = performance.now() - began;
    showLoading(Math.min(KARAOKE_WAIT_SHARE, Math.round(KARAOKE_WAIT_SHARE * (1 - Math.exp(-elapsed / KARAOKE_EXPECTED_MS)))));
  }, 80);
  try {
    await player.holdPlayback(async () => {
      const ready = await waitKaraoke((next) => next.state === 'failed' || (next.state === 'ready' && next.latency > 0), KARAOKE_START_TIMEOUT_MS);
      clearInterval(timer);
      if (ready.state === 'ready') {
        const from = loading.progress;
        const steps = 10;
        const pause = (ready.latency + KARAOKE_START_MARGIN_MS) / steps;
        for (let step = 1; step <= steps; step += 1) {
          showLoading(Math.round(from + ((100 - from) * step) / steps));
          await wait(pause);
        }
      }
      return 0;
    });
  } finally {
    clearInterval(timer);
    showLoading(null);
    karaokeFlow = false;
  }
}

// Extinction : le son entendu avait du retard ; la lecture recule d'autant, moins ce qui a encore été joué avant la coupure.
async function stopKaraoke(latency, apply) {
  karaokeFlow = true;
  try {
    await player.holdPlayback(async (pausedAt) => {
      const played = pausedAt === null ? latency : performance.now() - pausedAt;
      apply?.();
      await wait(KARAOKE_FADE_MS);
      return Math.max(0, latency - played);
    });
  } finally {
    karaokeFlow = false;
  }
}

subscribe((settings) => {
  const value = settings.karaoke ?? 0;
  const before = karaokeBefore;
  karaokeBefore = value;
  if (before === null || karaokeFlow) return;
  const model = getKaraoke();
  if (before === 0 && value > 0 && !KARAOKE_LOCKED.has(model.state)) startKaraoke();
  // Coupé par un mix ou une remise à zéro : le retard est rattrapé après coup.
  else if (before > 0 && value === 0 && model.state === 'ready') stopKaraoke(model.latency, null);
});

// Barre de chargement partagée par la carte et le bandeau des mix.
function loadingNode(className) {
  const label = el('span', { class: 'fx-load-label' });
  const fill = el('span', { class: 'fx-load-fill' });
  const node = el('div', { class: `fx-load ${className}`, attrs: { role: 'progressbar', 'aria-label': 'Préparation du karaoké', 'aria-valuemin': '0', 'aria-valuemax': '100' } }, [
    el('span', { class: 'fx-load-text' }, [el('span', { text: 'Préparation du karaoké' }), label]),
    el('span', { class: 'fx-load-track' }, [fill]),
  ]);
  let mounted = false;
  const stop = onLoading((state) => {
    if (mounted && !node.isConnected) {
      stop();
      return;
    }
    mounted = mounted || node.isConnected;
    node.classList.toggle('is-active', state.active);
    label.textContent = `${state.progress} %`;
    fill.style.transform = `scaleX(${state.progress / 100})`;
    node.setAttribute('aria-valuenow', String(state.progress));
  });
  return node;
}

// Carte du karaoké : grisée tant que le modèle n'est pas là, une fenêtre avant de l'allumer, une confirmation sur place avant de l'éteindre.
function karaokeCard({ title, hint, iconName }) {
  const key = 'karaoke';
  const spec = KNOBS[key];
  const range = RANGES[key];
  let current = 0;
  let asking = false;
  let model = getKaraoke();
  let blocked = false;

  const slider = createSlider({ label: spec.label, ariaLabel: spec.ariaLabel, min: range.min, max: range.max, neutral: range.neutral, step: spec.step, format: spec.format, onChange: (value) => choose(value) });

  const getLabel = el('span', { class: 'fx-karaoke-get-label' });
  const getNote = el('span', { class: 'fx-karaoke-get-note' });
  const getFill = el('span', { class: 'fx-karaoke-fill' });
  const get = pressable('fx-karaoke-get', [
    icon('download', 18),
    el('span', { class: 'fx-karaoke-get-text' }, [getLabel, getNote]),
    el('span', { class: 'fx-karaoke-track' }, [getFill]),
  ], () => {
    if (model.state !== 'downloading') downloadKaraoke();
  });

  const off = pressable('fx-ghost fx-karaoke-off', [el('span', { text: 'Désactiver' })], () => askOff());
  const keep = pressable('fx-ghost', [el('span', { text: 'Garder' })], () => closeConfirm());
  const stop = pressable('button fx-karaoke-stop', [el('span', { text: 'Désactiver' })], () => {
    closeConfirm();
    stopKaraoke(getKaraoke().latency ?? 0, () => update({ [key]: 0 }));
  });
  const confirm = el('div', { class: 'fx-karaoke-confirm', attrs: { role: 'group', 'aria-label': 'Désactiver le karaoké' } }, [
    el('span', { class: 'fx-karaoke-confirm-text', text: 'Désactiver le karaoké ?' }),
    el('span', { class: 'fx-karaoke-confirm-actions' }, [keep, stop]),
  ]);

  const node = section(title, [slider.node, confirm, get, loadingNode('fx-karaoke-load')], { audio: true, hint, className: 'fx-unit fx-karaoke' });
  const head = node.querySelector('.settings-section-head');
  head.prepend(icon(iconName, 17));
  head.append(off);

  function askOff() {
    node.classList.add('is-confirming');
    stop.focus();
  }

  function closeConfirm() {
    node.classList.remove('is-confirming');
  }

  async function choose(value) {
    if (asking) return;
    if (current === 0 && value > 0) {
      asking = true;
      const accepted = await openDialog({ title: 'Activer le karaoké IA ?', message: KARAOKE_COST, confirmLabel: 'Activer' });
      asking = false;
      if (accepted) update({ [key]: value });
      else slider.set(0);
      return;
    }
    if (current > 0 && value === 0) {
      slider.set(current);
      askOff();
      return;
    }
    update({ [key]: value });
  }

  function paint() {
    const locked = KARAOKE_LOCKED.has(model.state);
    node.classList.toggle('is-locked', locked);
    node.classList.toggle('is-on', current > 0 && !locked);
    node.dataset.model = model.state;
    slider.setDisabled(blocked || locked);
    if (locked) closeConfirm();
    getLabel.textContent = { missing: 'Télécharger le modèle', downloading: `Téléchargement… ${model.progress} %`, download_failed: 'Téléchargement impossible, réessayer' }[model.state] ?? '';
    getNote.textContent = model.state === 'download_failed' ? 'Vérifie ta connexion' : KARAOKE_SIZE;
    getFill.style.transform = `scaleX(${model.progress / 100})`;
  }

  let mounted = false;
  // La carte disparaît avec la page : l'écouteur part avec elle au premier état reçu ensuite.
  const unlisten = onKaraoke((next) => {
    if (mounted && !node.isConnected) {
      unlisten();
      return;
    }
    mounted = mounted || node.isConnected;
    model = next;
    paint();
  });

  return {
    node,
    sync(settings, fxStatus) {
      current = settings[key] ?? 0;
      blocked = isBlocked(fxStatus);
      if (!asking) slider.set(current);
      node.classList.toggle('is-blocked', blocked);
      if (current === 0) closeConfirm();
      paint();
    },
  };
}

async function askEqName() {
  if (!canSaveEqPreset()) {
    notify('Trop de courbes enregistrées : supprimes-en une.');
    return;
  }
  const values = await openDialog({ title: 'Enregistrer la courbe', message: 'La forme actuelle de l’égaliseur, rejouable sur 4, 8 ou 12 bandes.', fields: [{ name: 'name', label: 'Nom de la courbe', maxLength: '32', required: true }], confirmLabel: 'Enregistrer' });
  if (!values) return;
  if (saveEqPreset(values.name)) notify(`Courbe « ${values.name.trim()} » enregistrée`);
}

async function askMixName() {
  if (!canSaveMix()) {
    notify('Trop de mix enregistrés : supprimes-en un dans la page Mix.');
    return;
  }
  const values = await openDialog({ title: 'Enregistrer le mix', message: describe(), fields: [{ name: 'name', label: 'Nom du mix', maxLength: '32', required: true }], confirmLabel: 'Enregistrer' });
  if (!values) return;
  if (saveMix(values.name)) notify(`Mix « ${values.name.trim()} » enregistré`);
  else notify('Donne un nom au mix.');
}

function chooseMix(anchor) {
  const mine = listMixes().map((mix) => ({ label: mix.name, icon: 'sliders', onSelect: () => applyMix(mix.id) }));
  openMenu([
    ...(mine.length ? [{ heading: 'Mes mix' }, ...mine, { separator: true }] : []),
    { heading: 'Préréglages' },
    ...PRESETS.map((preset) => ({ label: preset.name, icon: 'disc', onSelect: () => applyPreset(preset.id) })),
  ], { label: 'Choisir un mix', anchor, below: false });
}

// Bouton Mix des effets rapides : mes mix, les classiques, et de quoi enregistrer ou personnaliser.
function mixPicker(openSettings) {
  const button = pressable('fx-panel-mix', [icon('sliders', 14), el('span', { text: 'Mix' }), icon('chevron', 12)], () => {
    const mine = listMixes().map((mix) => ({ label: mix.name, icon: 'sliders', onSelect: () => applyMix(mix.id) }));
    openMenu([
      ...(mine.length ? [{ heading: 'Mes mix' }, ...mine, { separator: true }] : []),
      { heading: 'Classiques' },
      ...PRESETS.map((preset) => ({ label: preset.name, icon: 'disc', onSelect: () => applyPreset(preset.id) })),
      { separator: true },
      { label: 'Enregistrer le mix actuel', icon: 'plus', onSelect: askMixName },
      { label: 'Personnaliser…', icon: 'edit', onSelect: openSettings },
    ], { label: 'Choisir un mix', anchor: button, below: false });
  }, { 'aria-haspopup': 'menu', title: 'Choisir un mix' });
  return button;
}

// Bandeau du bas de la page Effets : le mix en cours et les deux gestes qu'on fait dessus.
function mixBand() {
  const sig = signature();
  const summary = summaryLine('fx-band-summary');
  const choose = pressable('fx-ghost', [icon('sliders', 15), el('span', { text: 'Choisir un mix' })], () => chooseMix(choose), { 'aria-haspopup': 'menu' });
  const save = pressable('button fx-band-save', [icon('plus', 15), el('span', { text: 'Enregistrer le mix' })], askMixName);
  const node = el('section', { class: 'fx-band' }, [
    sig.node,
    el('div', { class: 'fx-band-text' }, [el('span', { class: 'fx-band-title', text: 'Mix' }), summary.node]),
    el('div', { class: 'fx-band-actions' }, [choose, save]),
    loadingNode('fx-band-load'),
  ]);
  return {
    node,
    sync(settings, status) {
      sig.set(settings);
      summary.sync(settings, status);
    },
  };
}

const SIGNATURE_BARS = [
  { label: 'Vitesse', level: (values) => Math.abs((values.rate ?? RANGES.rate.neutral) - RANGES.rate.neutral) / ((values.rate ?? 1) < 1 ? RANGES.rate.neutral - RANGES.rate.min : RANGES.rate.max - RANGES.rate.neutral) },
  { label: 'Graves', level: (values) => (values.bass ?? 0) / RANGES.bass.max },
  { label: 'Réverb', level: (values) => values.reverb ?? 0 },
  { label: 'Écho', level: (values) => values.echo ?? 0 },
  { label: '8D', level: (values) => values.pan8d ?? 0 },
  { label: 'Filtre', level: (values) => values.lowpass ?? 0 },
  { label: 'Punch', level: (values) => values.punch ?? 0 },
  { label: 'Largeur', level: (values) => Math.abs(values.width ?? 0) },
  { label: 'Karaoké', level: (values) => values.karaoke ?? 0 },
  { label: 'Lo-fi', level: (values) => values.lofi ?? 0 },
  { label: 'Vinyle', level: (values) => values.vinyl ?? 0 },
];

// Aperçu d'un mix : une barre par effet, d'autant plus haute que l'effet est poussé.
function signature() {
  const bars = SIGNATURE_BARS.map(({ label }) => el('i', { attrs: { title: label } }));
  const node = el('span', { class: 'mix-sig', attrs: { 'aria-hidden': 'true' } }, bars);
  return {
    node,
    set(values) {
      bars.forEach((bar, index) => bar.style.setProperty('--level', clamp(SIGNATURE_BARS[index].level(values), 0, 1).toFixed(3)));
    },
  };
}

function mixCard(mix, index, { onApply, actions = [] }) {
  const sig = signature();
  sig.set(mix.values);
  const main = pressable('mix-card-main', [
    sig.node,
    el('span', { class: 'fx-card-name', text: mix.name }),
    el('span', { class: 'fx-card-detail', text: presetSummary(mix.values) }),
  ], onApply, { 'aria-pressed': 'false' });
  const node = el('div', { class: 'mix-card' }, [main, actions.length ? el('div', { class: 'mix-card-actions' }, actions) : null]);
  node.style.setProperty('--i', index);
  return { node, main, mix };
}

function mixPage() {
  const current = signature();
  const summary = summaryLine('fx-mix-summary');
  const dice = icon('dice', 17);
  const generate = pressable('button fx-generate', [dice, el('span', { text: 'Générer un mix' })], () => {
    generateMix();
    replay(dice, 'is-rolling');
    replay(summary.node, 'is-fresh');
  });
  const resetAll = resetButton('fx-ghost fx-reset', [icon('reset', 15), el('span', { text: 'Remettre à zéro' })]);
  const nameInput = el('input', { class: 'mix-name', attrs: { type: 'text', maxlength: '32', placeholder: 'Nom du mix', 'aria-label': 'Nom du mix à enregistrer' } });
  const saveButton = el('button', { class: 'fx-ghost', attrs: { type: 'submit' } }, [icon('plus', 15), el('span', { text: 'Enregistrer' })]);
  const saveForm = el('form', { class: 'mix-save', attrs: { novalidate: true } }, [nameInput, saveButton]);
  saveForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!saveMix(nameInput.value)) {
      replay(nameInput, 'is-shaking');
      nameInput.focus();
      return;
    }
    nameInput.value = '';
  });

  const mineGrid = el('div', { class: 'mix-grid' });
  const mineEmpty = el('p', { class: 'settings-hint', text: 'Aucun mix enregistré. Règle tes effets ou génère un mix, donne-lui un nom, puis enregistre-le : il apparaîtra ici.' });
  const mineHint = el('p', { class: 'settings-hint', text: 'Clique pour l’appliquer. Pour le modifier : applique-le, change les effets, puis remplace-le.' });
  const builtIn = PRESETS.map((preset, index) => mixCard(preset, index, { onApply: () => applyPreset(preset.id) }));
  let mine = [];
  let mineKey = null;

  async function confirmRemoval(mix) {
    const confirmed = await openDialog({ title: `Supprimer « ${mix.name} » ?`, message: 'Le mix est retiré de la liste. Les effets en cours ne changent pas.', confirmLabel: 'Supprimer', danger: true });
    if (confirmed) removeMix(mix.id);
  }

  function rebuildMine(list) {
    mine = list.map((mix, index) => mixCard(mix, index, {
      onApply: () => applyMix(mix.id),
      actions: [
        pressable('mix-action', [icon('refresh', 14)], () => overwriteMix(mix.id), { title: 'Remplacer par les effets en cours', 'aria-label': `Remplacer ${mix.name} par les effets en cours` }),
        pressable('mix-action', [icon('trash', 14)], () => confirmRemoval(mix), { title: 'Supprimer', 'aria-label': `Supprimer ${mix.name}` }),
      ],
    }));
    mineGrid.replaceChildren(...mine.map((card) => card.node));
    mineGrid.hidden = mine.length === 0;
    mineEmpty.hidden = mine.length > 0;
    mineHint.hidden = mine.length === 0;
  }

  const node = el('div', { class: 'settings-stack' }, [
    section('Mix en cours', [
      el('div', { class: 'mix-current' }, [current.node, summary.node]),
      el('div', { class: 'fx-mix' }, [generate, resetAll, saveForm]),
    ], { hint: 'Règle les effets, ou tire un mix au hasard, puis garde-le sous un nom.' }),
    section('Mes mix', [mineHint, mineEmpty, mineGrid]),
    section('Préréglages', [el('div', { class: 'mix-grid' }, builtIn.map((card) => card.node))]),
  ]);

  return {
    node,
    sync(settings, status) {
      summary.sync(settings, status);
      current.set(settings);
      const list = listMixes();
      const key = JSON.stringify(list);
      if (key !== mineKey) {
        mineKey = key;
        rebuildMine(list);
      }
      for (const card of [...builtIn, ...mine]) card.main.setAttribute('aria-pressed', String(matchesPreset(settings, card.mix)));
      saveForm.classList.toggle('is-full', !canSaveMix());
    },
  };
}

function statusText(status) {
  if (!status.linked) return STATUS_UNLINKED;
  return STATUS_TEXTS[status.audio] ?? STATUS_TEXTS.idle;
}

function factRow(label) {
  const value = el('span', { class: 'fact-value' });
  return { value, node: el('div', { class: 'fact-row' }, [el('span', { class: 'fact-label', text: label }), value]) };
}

function enginePage() {
  const text = el('span');
  const line = el('p', { class: 'settings-status', attrs: { role: 'status' } }, [el('span', { class: 'settings-status-dot' }), text]);
  const noticeText = el('p', { class: 'settings-notice-text' });
  const retry = pressable('fx-ghost', [icon('reset', 15), el('span', { text: IS_MAC ? 'Autoriser' : 'Réessayer' })], retryAudio);
  const notice = el('div', { class: 'notice', attrs: { role: 'note' } }, [icon('alert', 18), el('div', { class: 'settings-notice-body' }, [noticeText, retry])]);
  const linked = factRow('Lecteur');
  const rate = factRow('Vitesse appliquée');
  const effects = factRow('Effets en cours');
  effects.node.classList.add('is-long');
  return {
    node: el('div', { class: 'settings-stack' }, [
      section('État', [line, notice]),
      section('Détails', [el('div', { class: 'fact-list' }, [linked.node, rate.node, effects.node])], { hint: 'Le moteur capte le son du lecteur, applique les effets et le rejoue aussitôt. Rien n’est enregistré.' }),
    ]),
    sync(settings, status) {
      if (!settings.engine) {
        line.dataset.state = 'idle';
        line.hidden = false;
        notice.hidden = true;
        text.textContent = 'Traitement audio désactivé';
        linked.value.textContent = '—';
        rate.value.textContent = '—';
        effects.value.textContent = 'Coupés';
        return;
      }
      line.dataset.state = status.linked ? status.audio : 'unlinked';
      text.textContent = statusText(status);
      line.hidden = isBlocked(status);
      notice.hidden = !isBlocked(status);
      noticeText.textContent = blockedTexts(status).notice;
      retry.hidden = status.reason !== 'denied';
      linked.value.textContent = status.linked ? 'Relié' : 'En attente d’un titre';
      rate.value.textContent = Number.isFinite(status.rate) ? formatRate(status.rate) : '—';
      effects.value.textContent = summarize();
    },
  };
}

const PLAN_LABELS = { premium: 'Premium', free: 'Gratuit', open: 'Gratuit' };
const HTTPS = 'https://';

function regionName(code) {
  try {
    return new Intl.DisplayNames(['fr'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

function accountPage(onLogout, profile) {
  const avatar = el('span', { class: 'profile-avatar' }, [icon('user', 30)]);
  const name = el('span', { class: 'profile-name', text: 'Compte Spotify' });
  const mail = el('span', { class: 'profile-mail', text: 'Chargement…' });
  const facts = el('div', { class: 'fact-list' });
  const logout = pressable('fx-ghost is-danger', [icon('logout', 16), el('span', { text: 'Se déconnecter' })], () => onLogout?.());
  const exporter = pressable('fx-ghost', [icon('copy', 16), el('span', { text: 'Exporter vers le téléphone' })], exportSession);

  function fill(user) {
    name.textContent = user.display_name || user.id || 'Compte Spotify';
    mail.textContent = user.email || 'Adresse non communiquée par Spotify';
    const url = user.images?.find((image) => typeof image?.url === 'string' && image.url.startsWith(HTTPS))?.url;
    if (url) {
      const image = el('img', { attrs: { src: url, alt: '', decoding: 'async' } });
      image.addEventListener('load', () => avatar.replaceChildren(image));
    }
    const rows = [
      ['Abonnement', PLAN_LABELS[user.product] ?? user.product],
      ['Pays', user.country ? regionName(user.country) : null],
      ['Abonnés', Number.isFinite(user.followers?.total) ? user.followers.total.toLocaleString('fr-FR') : null],
      ['Identifiant', user.id],
    ].filter(([, value]) => value);
    facts.replaceChildren(...rows.map(([label, value]) => {
      const row = factRow(label);
      row.value.textContent = value;
      return row.node;
    }));
  }

  Promise.resolve(profile).then((user) => {
    if (user) fill(user);
    else mail.textContent = 'Profil indisponible';
  }).catch(() => {
    mail.textContent = 'Profil indisponible';
  });

  return {
    node: el('div', { class: 'settings-stack' }, [
      section('Compte Spotify', [el('div', { class: 'profile' }, [avatar, el('div', { class: 'profile-text' }, [name, mail])]), facts], { className: 'is-profile' }),
      section('Exporter la session', [exporter], { hint: 'Copie de quoi connecter SpotiRust sur iPhone sans repasser par Spotify : colle-le dans l’app du téléphone, à la connexion.' }),
      section('Déconnexion', [logout], { hint: `Efface la session de ${THIS_DEVICE}. Tes playlists, tes mix et tes réglages restent en place.` }),
    ]),
  };
}

async function exportSession() {
  // Ailleurs que sous Linux, l'app demande elle-même par une fenêtre du système, qu'aucun plugin ne peut valider.
  const confirmed = !IS_LINUX || await openDialog({
    title: 'Exporter la session ?',
    message: 'Le texte copié donne accès à ton compte Spotify : ne le colle que dans SpotiRust sur ton téléphone, et nulle part ailleurs. Si Spotify renouvelle la connexion sur un appareil, l’autre peut devoir se reconnecter.',
    confirmLabel: 'Copier',
  });
  if (!confirmed) return;
  const reply = await request('session_export');
  if (reply?.cancelled) return;
  if (reply?.error || !reply?.spotify?.refreshToken) {
    notify(reply?.error ?? 'Export impossible');
    return;
  }
  try {
    // Le JSON que l'app iPhone attend à la connexion.
    await writeClipboard(JSON.stringify({ spotify: reply.spotify }));
    notify('Session copiée : colle-la dans SpotiRust sur ton téléphone');
  } catch {
    notify('Copie impossible');
  }
}

const CLIENT_ID_LENGTH = 32;
const APP_NAME_LENGTH = 40;
const APP_ID_EDGE = [6, 4];
const SPOTIFY_DASHBOARD = 'developer.spotify.com/dashboard';
export const APP_STEPS = [
  `Ouvre ${SPOTIFY_DASHBOARD} dans ton navigateur et crée une app.`,
  'Dans « Redirect URIs », colle l’adresse ci-dessous.',
  'Coche « Web API » et « Web Playback SDK », puis enregistre.',
  'Copie le « Client ID » de l’app et ajoute-le ici. Aucun secret n’est demandé.',
];

const QUOTA_REFRESH_MS = 1000;
// Au-delà, la barre passe à l'orange puis au rouge : l'app retient ses lectures avant que Spotify ne refuse.
const QUOTA_WARN = 0.6;
const QUOTA_HIGH = 0.85;

function quotaMeter() {
  const fill = el('b');
  const label = el('span', { class: 'app-quota-label' });
  const node = el('div', { class: 'app-quota' }, [el('span', { class: 'keys-meter app-quota-bar', attrs: { 'aria-hidden': 'true' } }, [fill]), label]);
  function show(usage, active) {
    if (!active) {
      node.dataset.level = 'idle';
      node.style.setProperty('--share', 0);
      label.textContent = 'Pas utilisée en ce moment';
      return;
    }
    if (usage?.blockedSeconds) {
      node.dataset.level = 'blocked';
      node.style.setProperty('--share', 1);
      label.textContent = `Limite atteinte : Spotify bloque encore ${usage.blockedSeconds} s`;
      return;
    }
    const share = usage ? Math.min(1, usage.sent / usage.budget) : 0;
    node.dataset.level = share >= QUOTA_HIGH ? 'high' : share >= QUOTA_WARN ? 'warn' : 'ok';
    node.style.setProperty('--share', share);
    label.textContent = usage ? `${usage.sent} requêtes sur ${usage.budget} permises en ${usage.windowSeconds} s` : 'Mesure en cours…';
  }
  return { node, show };
}

const shortClientId = (id) => `${id.slice(0, APP_ID_EDGE[0])}…${id.slice(-APP_ID_EDGE[1])}`;

// Le lecteur et les jetons appartiennent à l'app Spotify en cours : en changer repart d'une page neuve.
async function changeSpotifyApp(type, fields) {
  const state = await request(type, fields);
  if (state.error) {
    notify(state.error);
    return state;
  }
  location.reload();
  return state;
}

const CLIENT_ID_FORMAT = /^[0-9a-f]{32}$/;

// Le format est vérifié avant d'envoyer, puis Spotify confirme que l'app existe : l'erreur revient dans la même fenêtre.
export async function addSpotifyApp() {
  let draft = { clientId: '', name: '' };
  let problem = '';
  for (;;) {
    const values = await openDialog({
      title: 'Ajouter une app Spotify',
      message: problem || `Le Client ID se trouve dans le tableau de bord développeur de Spotify (${SPOTIFY_DASHBOARD}).`,
      confirmLabel: 'Ajouter et utiliser',
      fields: [
        { name: 'clientId', label: 'Client ID', value: draft.clientId, maxLength: CLIENT_ID_LENGTH + 8, required: true },
        { name: 'name', label: 'Nom (facultatif)', value: draft.name, maxLength: APP_NAME_LENGTH },
      ],
    });
    if (!values) return;
    draft = values;
    const clientId = values.clientId.trim().toLowerCase();
    if (!CLIENT_ID_FORMAT.test(clientId)) {
      problem = `Ce Client ID fait ${clientId.length} caractères : il en faut 32, chiffres et lettres de a à f. Recopie-le depuis ${SPOTIFY_DASHBOARD}.`;
      continue;
    }
    const state = await request('app_add', { client_id: clientId, name: values.name });
    if (!state.error) {
      location.reload();
      return;
    }
    problem = state.error;
  }
}

export const listSpotifyApps = () => request('apps');
export const useSpotifyApp = (clientId) => changeSpotifyApp('app_use', { client_id: clientId });

function spotifyAppRow(app, index) {
  const actions = [];
  if (app.active) actions.push(el('span', { class: 'app-flag' }, [icon('check', 13), el('span', { text: 'Utilisée' })]));
  else actions.push(pressable('fx-ghost app-use', [el('span', { text: 'Utiliser' })], () => useSpotifyApp(app.clientId), { 'aria-label': `Utiliser ${app.name}` }));
  if (!app.builtIn) {
    actions.push(pressable('mix-action', [icon('trash', 14)], async () => {
      const confirmed = await openDialog({
        title: `Retirer « ${app.name} » ?`,
        message: app.active ? `Sa session est effacée de ${THIS_DEVICE} et SpotiRust repasse sur l’app fournie.` : `Sa session est effacée de ${THIS_DEVICE}.`,
        confirmLabel: 'Retirer',
        danger: true,
      });
      if (!confirmed) return;
      if (app.active) changeSpotifyApp('app_remove', { client_id: app.clientId });
      else request('app_remove', { client_id: app.clientId }).then((state) => (state.error ? notify(state.error) : app.onRemoved(state)));
    }, { title: 'Retirer', 'aria-label': `Retirer ${app.name}` }));
  }
  const quota = quotaMeter();
  quota.show(null, app.active);
  if (app.active) app.onQuota(quota);
  const row = el('div', { class: app.active ? 'app-row is-active' : 'app-row' }, [
    el('span', { class: 'app-mark' }, [icon('link', 16)]),
    el('div', { class: 'app-text' }, [el('span', { class: 'app-name', text: app.name }), el('span', { class: 'app-id', text: shortClientId(app.clientId) }), quota.node]),
    el('div', { class: 'app-actions' }, actions),
  ]);
  row.style.setProperty('--index', index);
  return row;
}

function spotifyAppsPage() {
  const list = el('div', { class: 'app-list' });
  const state = el('p', { class: 'settings-hint', attrs: { role: 'status' } });
  const login = pressable('fx-ghost', [icon('link', 16), el('span', { text: 'Se connecter avec cette app' })], () => send('login'));
  const add = pressable('fx-ghost', [icon('plus', 16), el('span', { text: 'Ajouter une app' })], () => addSpotifyApp());
  const uri = el('span', { class: 'fact-value' });
  const copy = pressable('mix-action', [icon('copy', 14)], async () => {
    try {
      await writeClipboard(uri.textContent);
      notify('Adresse copiée');
    } catch {
      notify('Copie impossible : sélectionne l’adresse à la main');
    }
  }, { title: 'Copier', 'aria-label': 'Copier l’adresse de redirection' });

  let activeQuota = null;
  const refreshQuota = () => {
    if (activeQuota) request('api_usage').then((usage) => activeQuota?.show(usage, true));
  };
  // La mesure ne tourne que page affichée et fenêtre visible, et s'arrête quand les réglages quittent l'écran.
  let shown = false;
  const timer = setInterval(() => {
    if (list.isConnected) {
      shown = true;
      if (!document.hidden) refreshQuota();
    } else if (shown || !document.querySelector('.settings')) clearInterval(timer);
  }, QUOTA_REFRESH_MS);

  function fill(data) {
    if (!Array.isArray(data?.apps)) return;
    activeQuota = null;
    list.replaceChildren(...data.apps.map((app, index) => spotifyAppRow({ ...app, onRemoved: fill, onQuota: (quota) => { activeQuota = quota; } }, index)));
    refreshQuota();
    uri.textContent = data.redirectUri;
    login.hidden = data.loggedIn;
    state.textContent = data.loggedIn ? 'L’app utilisée est reliée à ton compte Spotify.' : 'L’app utilisée n’est pas encore reliée à ton compte : connecte-toi pour t’en servir.';
    const full = data.apps.length > data.max;
    add.setAttribute('aria-disabled', String(full));
    add.tabIndex = full ? -1 : 0;
  }

  listSpotifyApps().then(fill);

  return {
    node: el('div', { class: 'settings-stack' }, [
      section('Apps enregistrées', [list, state, el('div', { class: 'app-buttons' }, [login, add])], {
        hint: 'SpotiRust parle à Spotify au nom d’une app développeur. Tu peux en enregistrer plusieurs et passer de l’une à l’autre ; chacune garde sa propre connexion. Changer d’app recharge SpotiRust.',
      }),
      section('Créer ta propre app', [
        el('ol', { class: 'app-steps' }, APP_STEPS.map((text) => el('li', { text }))),
        el('div', { class: 'fact-row app-uri' }, [el('span', { class: 'fact-label', text: 'Redirect URI' }), uri, copy]),
      ], { hint: 'Une app à toi a son propre quota de requêtes : elle ne dépend plus de l’app fournie. Spotify ne publie pas son quota exact : la barre compte les requêtes envoyées sur 30 s face au plafond que SpotiRust s’impose, sous celui de Spotify.' }),
    ]),
  };
}

function themePreview() {
  return el('div', { class: 'theme-preview', attrs: { 'aria-hidden': 'true' } }, [
    el('div', { class: 'theme-preview-side' }, [el('i'), el('i', { class: 'is-on' }), el('i')]),
    el('div', { class: 'theme-preview-main' }, [
      el('span', { class: 'theme-preview-title' }),
      el('span', { class: 'theme-preview-play' }, [icon('play', 13)]),
      el('span', { class: 'theme-preview-bar' }, [el('i')]),
    ]),
  ]);
}

function appearancePage() {
  const swatch = (label, onClick, extraClass = '') => el('button', { class: `thumb-choice ${extraClass}`.trim(), text: extraClass ? '' : label, attrs: { type: 'button', title: label, 'aria-label': label, 'aria-pressed': 'false' }, on: { click: onClick } });
  const accents = ACCENTS.map(({ label, color }) => {
    const button = swatch(label, () => change({ accent: color }), 'is-tint');
    button.style.setProperty('--tint', color);
    return button;
  });
  const picker = el('input', { class: 'theme-picker', attrs: { type: 'color', 'aria-label': 'Couleur personnalisée' } });
  const custom = el('label', { class: 'thumb-choice theme-custom' }, [el('span', { text: 'Autre couleur' }), picker]);
  const bases = BASES.map((base) => {
    const button = swatch(base.label, () => change({ base: base.id }), 'is-tint is-base');
    button.style.setProperty('--tint', base.raised);
    return button;
  });

  const basePicker = el('input', { class: 'theme-picker', attrs: { type: 'color', 'aria-label': 'Couleur de fond personnalisée' } });
  const customBase = el('label', { class: 'thumb-choice theme-custom' }, [el('span', { text: 'Autre couleur' }), basePicker]);

  const coverSwitch = pressable('fx-switch', [
    el('span', { class: 'fx-switch-track' }, [el('span', { class: 'fx-switch-thumb' })]),
    el('span', { class: 'fx-switch-label', text: 'Couleurs de la pochette' }),
  ], () => change({ fromCover: !readTheme().fromCover }), { role: 'switch', 'aria-checked': 'false' });

  const hdSwitch = switchNode('Pochettes en haute résolution', () => {
    setHdCovers(!hdCoversEnabled());
    hdSwitch.setAttribute('aria-checked', String(hdCoversEnabled()));
  });
  hdSwitch.setAttribute('aria-checked', String(hdCoversEnabled()));

  function show(theme) {
    coverSwitch.setAttribute('aria-checked', String(theme.fromCover));
    accents.forEach((button, index) => button.setAttribute('aria-pressed', String(ACCENTS[index].color === theme.accent)));
    bases.forEach((button, index) => button.setAttribute('aria-pressed', String(BASES[index].id === theme.base)));
    custom.classList.toggle('is-on', !ACCENTS.some((accent) => accent.color === theme.accent));
    picker.value = theme.accent;
    customBase.classList.toggle('is-on', theme.base === CUSTOM_BASE);
    if (theme.baseColor) basePicker.value = theme.baseColor;
  }

  // Choisir une couleur à la main reprend la main sur la pochette.
  function change(patch) {
    show(writeTheme({ fromCover: false, ...patch }));
  }

  picker.addEventListener('input', () => change({ accent: picker.value.toLowerCase() }));
  basePicker.addEventListener('input', () => change({ base: CUSTOM_BASE, baseColor: basePicker.value.toLowerCase() }));
  show(readTheme());
  return {
    node: el('div', { class: 'settings-stack' }, [
      section('Aperçu', [themePreview()]),
      section('Pochette', [switchRow({ node: coverSwitch }, 'L’accent et la teinte du fond suivent la pochette du titre en cours, en douceur à chaque changement. Les couleurs choisies plus bas reviennent dès que tu coupes l’option.'), switchRow({ node: hdSwitch }, 'Charge toujours la plus grande image de Spotify (640 px), plus nette partout mais plus lourde en mémoire. S’applique aux pages ouvertes ensuite.')]),
      section('Couleur d’accent', [el('div', { class: 'thumb-row', attrs: { role: 'group', 'aria-label': 'Couleur d’accent' } }, [...accents, custom])], { hint: 'Boutons, lecture en cours et éléments actifs.' }),
      section('Ambiance du fond', [el('div', { class: 'thumb-row', attrs: { role: 'group', 'aria-label': 'Ambiance du fond' } }, [...bases, customBase])], { hint: 'La teinte sombre des panneaux et du fond. Une couleur libre est assombrie pour garder le texte lisible.' }),
    ]),
  };
}

const STAGE_TEXTS = {
  pulse: 'Fond qui pulse avec le son',
  pulseHint: 'Le fond s’éclaircit selon le niveau sonore réel. C’est l’option la plus gourmande : environ 100 Mo de plus tant que le plein écran est ouvert en lecture. Sans effet sur un fond uni ou si macOS réduit les animations.',
  windowFull: 'Passer la fenêtre en plein écran',
  windowFullHint: 'À l’ouverture, la fenêtre occupe tout l’écran du Mac ; elle revient à sa taille en fermant.',
  backdropHint: 'Le fond uni est le plus léger : pas d’image floutée à composer.',
  dimHint: 'Plus le fond est sombre, plus les paroles sont lisibles.',
};

// Maintenu, le bouton fait entendre le son d'origine ; relâché, la qualité choisie revient.
function compareButton() {
  const label = el('span', { text: 'Maintenir pour comparer' });
  const node = el('button', { class: 'fx-ghost compare-button', attrs: { type: 'button', 'aria-pressed': 'false', title: 'Maintenir pour entendre le son d’origine' } }, [icon('volume', 15), label]);
  const hold = (on) => {
    if (on && node.disabled) return;
    compareOriginal(on);
    node.setAttribute('aria-pressed', String(on));
    label.textContent = on ? 'Son d’origine' : 'Maintenir pour comparer';
  };
  const isHoldKey = (event) => event.key === ' ' || event.key === 'Enter';
  node.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    node.setPointerCapture(event.pointerId);
    hold(true);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) node.addEventListener(type, () => hold(false));
  node.addEventListener('keydown', (event) => {
    if (!isHoldKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) hold(true);
  });
  node.addEventListener('keyup', (event) => {
    if (!isHoldKey(event)) return;
    event.preventDefault();
    hold(false);
  });
  window.addEventListener('blur', () => hold(false));
  return {
    node,
    setReady(ready) {
      if (!ready) hold(false);
      node.disabled = !ready;
    },
  };
}

function choiceRow(label, options, onPick) {
  const buttons = options.map((option) => pressable('fx-chip', [document.createTextNode(option.label)], () => onPick(option.id), { 'aria-pressed': 'false' }));
  return {
    node: el('div', { class: 'fx-chips', attrs: { role: 'group', 'aria-label': label } }, buttons),
    show: (id) => buttons.forEach((button, index) => button.setAttribute('aria-pressed', String(options[index].id === id))),
  };
}

function stageSwitch(label, key, change) {
  const node = pressable('fx-switch', [
    el('span', { class: 'fx-switch-track' }, [el('span', { class: 'fx-switch-thumb' })]),
    el('span', { class: 'fx-switch-label', text: label }),
  ], () => change({ [key]: node.getAttribute('aria-checked') !== 'true' }), { role: 'switch', 'aria-checked': 'false' });
  return { node, show: (prefs) => node.setAttribute('aria-checked', String(prefs[key])) };
}

function stagePage() {
  const change = (patch) => show(writeStagePrefs(patch));
  const pulse = stageSwitch(STAGE_TEXTS.pulse, 'pulse', change);
  const windowFull = stageSwitch(STAGE_TEXTS.windowFull, 'windowFull', change);
  const level = createSlider({ label: 'Intensité', ariaLabel: 'Intensité de la pulsation', ...STAGE_RANGES.pulseLevel, format: formatPercent, onChange: (pulseLevel) => change({ pulseLevel }) });
  const dim = createSlider({ label: 'Assombrissement', ariaLabel: 'Assombrissement du fond', ...STAGE_RANGES.dim, format: formatPercent, onChange: (value) => change({ dim: value }) });
  const backdrops = choiceRow('Fond', BACKDROPS, (backdrop) => change({ backdrop }));
  const sizes = choiceRow('Taille des paroles', TEXT_SIZES, (textSize) => change({ textSize }));
  const restore = pressable('fx-ghost fx-reset', [icon('reset', 15), el('span', { text: 'Réglages d’origine' })], () => show(resetStagePrefs()));

  function show(prefs) {
    pulse.show(prefs);
    windowFull.show(prefs);
    level.set(prefs.pulseLevel);
    dim.set(prefs.dim);
    backdrops.show(prefs.backdrop);
    sizes.show(prefs.textSize);
    const covered = prefs.backdrop === BACKDROP_COVER;
    level.setDisabled(!prefs.pulse || !covered);
    dim.setDisabled(!covered);
  }

  show(readStagePrefs());
  return {
    node: el('div', { class: 'settings-stack' }, [
      section('Pulsation', [switchRow(pulse, STAGE_TEXTS.pulseHint), level.node]),
      section('Fond', [backdrops.node, dim.node], { hint: `${STAGE_TEXTS.backdropHint} ${STAGE_TEXTS.dimHint}` }),
      section('Paroles', [sizes.node], { hint: 'Taille du texte des paroles en plein écran.' }),
      section('Fenêtre', [switchRow(windowFull, STAGE_TEXTS.windowFullHint), restore]),
    ]),
  };
}

const TOAST_TEXTS = {
  enabled: 'Annoncer chaque changement de titre',
  enabledHint: 'Une pastille apparaît en haut à droite de l’écran avec la pochette, le titre et l’artiste, puis repart au bout de 3 secondes. Elle bascule si le titre change pendant qu’elle est là.',
  pinned: 'Toujours affichée',
  pinnedHint: 'La pastille reste à l’écran avec le titre en cours au lieu de repartir.',
  avoidFront: 'Masquer quand SpotiRust est au premier plan',
  avoidFrontHint: 'Inutile d’annoncer un titre que tu as déjà sous les yeux.',
  hoverHint: 'Elle ne capte jamais la souris : au survol elle devient transparente et tes clics passent à travers.',
  preview: 'Tester',
  previewIdle: 'Lance un titre pour tester la pastille.',
};

function toastPage() {
  const change = (patch) => show(writeToastPrefs(patch));
  const enabled = stageSwitch(TOAST_TEXTS.enabled, 'enabled', change);
  const pinned = stageSwitch(TOAST_TEXTS.pinned, 'pinned', change);
  const avoidFront = stageSwitch(TOAST_TEXTS.avoidFront, 'avoidFront', change);
  const preview = pressable('fx-ghost', [icon('play', 15), el('span', { text: TOAST_TEXTS.preview })], () => {
    if (!previewToast()) notify(TOAST_TEXTS.previewIdle);
  });

  function show(prefs) {
    for (const control of [enabled, pinned, avoidFront]) control.show(prefs);
    setLocked([pinned.node, avoidFront.node, preview], !prefs.enabled);
  }

  show(readToastPrefs());
  return {
    node: el('div', { class: 'settings-stack' }, [
      section('Pastille', [switchRow(enabled, TOAST_TEXTS.enabledHint), preview], { hint: TOAST_TEXTS.hoverHint }),
      section('Comportement', [switchRow(pinned, TOAST_TEXTS.pinnedHint), switchRow(avoidFront, TOAST_TEXTS.avoidFrontHint)]),
    ]),
  };
}

const HAPTIC_TEXTS = {
  enabled: 'Retour haptique du trackpad',
  enabledHint: 'Une légère secousse sous le doigt quand tu presses un bouton, un interrupteur ou un onglet.',
  sliders: 'Crans sur les curseurs',
  slidersHint: 'De petits crans pendant que tu glisses le volume, la progression ou un réglage.',
  strengthHint: 'macOS ne propose que trois secousses, assez proches : la différence reste subtile.',
  deviceHint: 'Ne se sent que sur un trackpad Force Touch (celui du MacBook ou un Magic Trackpad), le doigt posé dessus.',
  preview: 'Tester',
  music: 'Musique tactile',
  musicHint: 'Le trackpad suit la musique, même sans le toucher : chaque coup a sa force et sa texture (grosse caisse profonde, caisse claire sèche, charleston léger), les graves tenus vibrent en continu et les passages calmes restent doux. Garde la main ou le poignet posé sur le Mac pour le sentir. Le traitement audio doit être activé dans Lecture.',
  detailHint: '« Rythme seul » ne garde que la grosse caisse.',
  powerHint: 'À 100 %, la force suit la musique telle quelle. Au-dessus, les coups légers ressortent davantage ; le moteur ne dépasse jamais sa force normale.',
  noTrackpad: 'Aucun trackpad Force Touch trouvé sur ce Mac (souris, ou ancien trackpad) : les secousses ne peuvent pas se sentir. Branche ou allume un Magic Trackpad, il sera reconnu tout seul.',
  engineOff: 'Le traitement audio est coupé : la musique tactile ne reçoit pas la musique. Active-le dans Son, Lecture.',
  engineWaiting: 'Le moteur audio n’est pas encore actif : la musique tactile démarrera avec lui.',
  delayHint: 'Avec un casque ou une enceinte sans fil le son arrive en retard : augmente jusqu’à ce que les secousses tombent sur le rythme.',
};

function hapticPage() {
  const change = (patch) => show(writeHapticPrefs(patch));
  const enabled = stageSwitch(HAPTIC_TEXTS.enabled, 'enabled', change);
  const sliders = stageSwitch(HAPTIC_TEXTS.sliders, 'sliders', change);
  const music = stageSwitch(HAPTIC_TEXTS.music, 'music', change);
  const details = choiceRow('Détail', MUSIC_DETAILS, (musicDetail) => change({ musicDetail }));
  const delay = createSlider({ label: 'Retard', ariaLabel: 'Retard des secousses', ...MUSIC_DELAY, format: (value) => `${value}${NBSP}ms`, onChange: (musicDelay) => change({ musicDelay }) });
  const power = createSlider({ label: 'Intensité', ariaLabel: 'Intensité de la musique tactile', ...MUSIC_POWER, format: (value) => `${Math.round(value * 100)}${NBSP}%`, onChange: (musicPower) => change({ musicPower }) });
  const strengths = choiceRow('Force', HAPTIC_STRENGTHS, (strength) => {
    change({ strength });
    previewHaptic();
  });
  const preview = pressable('fx-ghost', [icon('play', 15), el('span', { text: HAPTIC_TEXTS.preview })], previewHaptic);
  const deviceText = el('p', { class: 'settings-notice-text', text: HAPTIC_TEXTS.noTrackpad });
  const deviceNotice = el('div', { class: 'notice', attrs: { role: 'note', hidden: '' } }, [icon('alert', 18), el('div', { class: 'settings-notice-body' }, [deviceText])]);
  const musicText = el('p', { class: 'settings-notice-text' });
  const musicNotice = el('div', { class: 'notice', attrs: { role: 'note', hidden: '' } }, [icon('alert', 18), el('div', { class: 'settings-notice-body' }, [musicText])]);
  request('haptic_status').then((reply) => {
    deviceNotice.hidden = reply?.trackpad !== false;
  }).catch(() => {});

  function show(prefs) {
    for (const control of [enabled, sliders, music]) control.show(prefs);
    strengths.show(prefs.strength);
    setLocked([sliders.node, preview, ...strengths.node.children], !prefs.enabled);
    details.show(prefs.musicDetail);
    power.set(prefs.musicPower);
    power.setDisabled(!prefs.music);
    delay.set(prefs.musicDelay);
    delay.setDisabled(!prefs.music);
    setLocked([...details.node.children], !prefs.music);
  }

  show(readHapticPrefs());
  return {
    node: el('div', { class: 'settings-stack' }, [
      section('Trackpad', [deviceNotice, switchRow(enabled, HAPTIC_TEXTS.enabledHint), switchRow(sliders, HAPTIC_TEXTS.slidersHint)], { hint: HAPTIC_TEXTS.deviceHint }),
      section('Force', [strengths.node, preview], { hint: HAPTIC_TEXTS.strengthHint }),
      section('Musique', [switchRow(music, HAPTIC_TEXTS.musicHint), musicNotice, details.node, el('p', { class: 'settings-hint', text: HAPTIC_TEXTS.detailHint }), power.node, el('p', { class: 'settings-hint', text: HAPTIC_TEXTS.powerHint }), delay.node, el('p', { class: 'settings-hint', text: HAPTIC_TEXTS.delayHint })]),
    ]),
    // La musique tactile vit du moteur audio : s'il ne tourne pas, la page le dit au lieu de rester muette.
    sync(settings, status) {
      const text = !readHapticPrefs().music ? '' : !settings.engine ? HAPTIC_TEXTS.engineOff : status.audio === 'ok' ? '' : HAPTIC_TEXTS.engineWaiting;
      musicText.textContent = text;
      musicNotice.hidden = !text;
    },
  };
}

const STORAGE_PREFIX = 'spotirust.';
const BYTES_PER_KILO = 1024;
const SIZE_UNITS = ['o', 'Ko', 'Mo', 'Go'];
const USAGE_REFRESH_MS = 1500;
const DISK_MIN_SHARE = 0.012;
const GAUGE_CENTER = 50;
const GAUGE_RADIUS = 42;
const SPARK_WIDTH = 200;
const SPARK_HEIGHT = 44;
const SPARK_PAD = 4;
const SPARK_POINTS = 40;
const FULL_LOAD = 100;
// Ce que l'app garde dans son stockage local, clé par clé. Les clés absentes de la liste sont regroupées en « Petits réglages ».
const STORED_ITEMS = [
  { key: 'spotirust.api-cache', label: 'Réponses de Spotify gardées en cache', clearable: true },
  { key: 'spotirust.peeks', label: 'Aperçus des playlists Spotify', clearable: true },
  { key: 'spotirust.thumbStyles', label: 'Miniatures personnalisées', clearable: true },
  { key: 'spotirust.fx-quick', label: 'Effets rapides choisis', clearable: true },
  { key: 'spotirust.eq-presets', label: 'Courbes d’égaliseur enregistrées', clearable: true },
  { key: 'spotirust.sidebarOrder', label: 'Ordre des playlists dans la colonne', clearable: true },
  { key: 'spotirust.bpm', label: 'Tempo des titres déjà écoutés', clearable: true },
  { key: 'spotirust.history', label: 'Compteur d’écoutes de la Rétrospective', clearable: true },
  { key: 'spotirust.wrapped', label: 'Historique Spotify importé', clearable: true },
  { key: 'spotirust.lastPlayback', label: 'Reprise de la dernière lecture', clearable: true },
  { key: 'spotirust.folders', label: 'Dossiers' },
  { key: 'spotirust.pinned', label: 'Playlists épinglées' },
  { key: 'spotirust.fx', label: 'Effets et égaliseur' },
  { key: 'spotirust.mixes', label: 'Mes mix' },
  { key: 'spotirust.theme', label: 'Couleurs' },
  { key: 'spotirust.stage', label: 'Plein écran des paroles' },
  { key: 'spotirust.toast', label: 'Pastille de titre' },
];
// Les dossiers de l'app sur le disque, mesurés par Rust.
const DISK_ITEMS = [
  {
    id: 'cache', label: 'Pochettes et cache', hint: 'pochettes, lecteur Spotify, scripts : macOS le vide seul si la place manque',
    clear: { label: 'Vider', title: 'Vider le cache web ?', message: 'Les pochettes et le lecteur seront téléchargés de nouveau au fil de la navigation : les pages seront un peu plus lentes à s’afficher au début. Ta session et tes réglages restent.' },
  },
  { id: 'web', label: 'Données web', hint: 'session du lecteur et réglages listés plus bas' },
  {
    id: 'responses', label: 'Réponses Spotify', hint: 'playlists, albums et titres likés lus récemment, pour un affichage immédiat',
    clear: { label: 'Vider', title: 'Vider les réponses gardées ?', message: 'Tout sera redemandé à Spotify : l’app fera plus de requêtes pendant un moment, et la page artiste devra relire tes titres likés.' },
  },
  {
    id: 'model', label: 'Modèle karaoké', hint: 'retéléchargé depuis la carte Karaoké si tu le réactives',
    clear: { label: 'Supprimer', title: 'Supprimer le modèle IA ?', message: 'Le karaoké ne marchera plus jusqu’à ce que tu retélécharges le modèle (67 Mo) depuis la carte Karaoké.' },
  },
  { id: 'settings', label: 'Données de l’app', hint: 'apps Spotify reliées, historique ListenBrainz, mix enregistrés' },
];

const sizeOf = (key) => new Blob([key, localStorage.getItem(key) ?? '']).size;
const decimal = (value, digits = 1) => value.toFixed(digits).replace('.', ',');

function formatSize(bytes) {
  let value = bytes;
  let unit = 0;
  while (value >= BYTES_PER_KILO && unit < SIZE_UNITS.length - 1) {
    value /= BYTES_PER_KILO;
    unit += 1;
  }
  return `${unit ? decimal(value) : value} ${SIZE_UNITS[unit]}`;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs = {}, children = []) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

const PLUGIN_TEXTS = {
  folder: 'Ouvrir le dossier',
  empty: 'Aucun plugin installé',
  emptyHint: 'Un plugin est un dossier posé dans le dossier des plugins, avec un plugin.json. Le guide complet est dans docs/plugins du dépôt SpotiRust : effets audio en Rust, boutons et pages en JavaScript.',
  effect: 'Effet audio',
  script: 'Interface',
  engineOff: 'Le traitement audio est coupé : l’effet ne s’entendra qu’une fois activé dans Son › Lecture.',
  reset: 'Réglages d’origine',
  remove: 'Désinstaller',
  removeStore: 'Tu pourras le réinstaller depuis la Boutique.',
  removeByHand: 'Tu l’as ajouté toi-même : son dossier est mis de côté dans « plugins-backup », rien n’est effacé.',
  sandbox: 'Les effets audio tournent isolés : ils ne voient que le son. Un script d’interface, lui, a les mêmes droits que SpotiRust : n’installe que ceux dont tu connais l’auteur.',
};
const PLUGIN_SLIDER_STEPS = 200;

function formatPluginValue(param, value) {
  const digits = param.step >= 1 || Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2;
  const text = value.toLocaleString('fr-FR', { maximumFractionDigits: digits });
  return param.unit ? `${text} ${param.unit}` : text;
}

// Un réglage logarithmique se glisse en proportion (de 20 Hz à 20 kHz, chaque octave a la même place).
function pluginParamControl(plugin, param, index) {
  const value = plugin.effect.values[index];
  const send = (next) => setPluginParam(plugin.id, index, next);
  if (param.kind === 'toggle') {
    const node = pressable('fx-switch', [
      el('span', { class: 'fx-switch-track' }, [el('span', { class: 'fx-switch-thumb' })]),
      el('span', { class: 'fx-switch-label', text: param.name }),
    ], () => {
      const on = node.getAttribute('aria-checked') !== 'true';
      node.setAttribute('aria-checked', String(on));
      send(on ? 1 : 0);
    }, { role: 'switch', 'aria-checked': String(value >= 0.5) });
    return node;
  }
  if (param.kind === 'choice') {
    const choice = choiceRow(param.name, param.options.map((label, id) => ({ id, label })), (id) => {
      choice.show(id);
      send(id);
    });
    choice.show(Math.round(value));
    return el('div', { class: 'plugin-choice' }, [el('span', { class: 'dial-label', text: param.name }), choice.node]);
  }
  const logarithmic = param.log && param.min > 0;
  const toPosition = (raw) => (logarithmic ? Math.log(raw / param.min) / Math.log(param.max / param.min) : raw);
  const fromPosition = (position) => (logarithmic ? param.min * (param.max / param.min) ** position : position);
  const snap = (raw) => (param.step > 0 ? Math.round(raw / param.step) * param.step : raw);
  const slider = createSlider({
    label: param.name,
    min: logarithmic ? 0 : param.min,
    max: logarithmic ? 1 : param.max,
    neutral: toPosition(param.default),
    step: logarithmic ? 1 / PLUGIN_SLIDER_STEPS : param.step > 0 ? param.step : (param.max - param.min) / PLUGIN_SLIDER_STEPS,
    format: (position) => formatPluginValue(param, snap(fromPosition(position))),
    onChange: (position) => send(snap(fromPosition(position))),
  });
  slider.set(toPosition(value));
  return slider.node;
}

// Image d'un plugin ; sans image ou si elle ne se charge pas, une tuile porte l'initiale de son nom.
function pluginArt(source, name, className) {
  const node = el('span', { class: `plugin-art ${className}`, attrs: { 'aria-hidden': 'true' } }, [
    el('span', { class: 'plugin-art-letter', text: [...String(name).trim()][0]?.toUpperCase() ?? '?' }),
  ]);
  if (!source) return node;
  const image = el('img', { attrs: { src: source, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' } });
  image.addEventListener('load', () => node.classList.add('is-loaded'));
  image.addEventListener('error', () => image.remove());
  node.append(image);
  return node;
}

// Compte GitHub lu par la CI au moment de la publication : contrairement au champ « author », il ne se déclare pas.
function publisherLink(login) {
  return el('button', {
    class: 'plugin-author',
    attrs: { type: 'button', title: `Publié par ${login} : ouvrir son profil GitHub`, 'aria-label': `Publié par ${login}, ouvrir son profil GitHub` },
    on: { click: () => openPluginAuthor(login) },
  }, [pluginArt(`/store/@/${login}`, login, 'plugin-avatar'), el('span', { class: 'plugin-author-name', text: login })]);
}

// Vrai si le plugin a bien été retiré.
async function uninstallPlugin(plugin) {
  const confirmed = await openDialog({
    title: `Désinstaller « ${plugin.name} » ?`,
    message: plugin.fromStore ? PLUGIN_TEXTS.removeStore : PLUGIN_TEXTS.removeByHand,
    confirmLabel: PLUGIN_TEXTS.remove,
    danger: true,
  });
  if (!confirmed) return false;
  try {
    await storeRemove(plugin.id);
    notify(`${plugin.name} désinstallé`);
    return true;
  } catch (error) {
    notify(`${plugin.name} : ${error?.message ?? error}`);
    return false;
  }
}

function pluginCard(plugin, engineOn, listing, onRemoved = () => {}) {
  const problem = plugin.error ?? plugin.scriptError ?? null;
  const toggle = pressable('fx-switch', [
    el('span', { class: 'fx-switch-track' }, [el('span', { class: 'fx-switch-thumb' })]),
    el('span', { class: 'fx-switch-label', text: plugin.enabled ? 'Activé' : 'Désactivé' }),
  ], () => setPluginEnabled(plugin.id, !plugin.enabled), { role: 'switch', 'aria-checked': String(plugin.enabled), 'aria-label': `Activer ${plugin.name}` });
  const tags = [plugin.effect ? PLUGIN_TEXTS.effect : null, plugin.script ? PLUGIN_TEXTS.script : null].filter(Boolean);
  const pages = plugin.enabled ? pluginSettingsPages().filter((page) => page.plugin === plugin.id) : [];
  const params = pages.some((page) => page.replacesControls) ? [] : plugin.effect?.params ?? [];
  const controls = plugin.enabled && params.length
    ? el('div', { class: 'plugin-params' }, [
        ...params.map((param, index) => {
          const control = pluginParamControl(plugin, param, index);
          return param.hint ? el('div', { class: 'plugin-param' }, [control, el('p', { class: 'settings-hint', text: param.hint })]) : control;
        }),
        pressable('fx-ghost fx-reset', [icon('reset', 15), el('span', { text: PLUGIN_TEXTS.reset })], () => resetPluginParams(plugin.id)),
      ])
    : null;
  const custom = pages.length ? el('div', { class: 'plugin-params plugin-custom' }, pages.map(pluginInlinePage)) : null;
  const publisher = listing?.fromStore ? listing.publisher : null;
  const byline = [publisher ? null : plugin.author, plugin.version && `v${plugin.version}`].filter(Boolean).join(' · ');
  return el('article', { class: `plugin-card${plugin.enabled ? ' is-on' : ''}${problem ? ' has-problem' : ''}` }, [
    el('header', { class: 'plugin-card-head' }, [
      pluginArt(plugin.icon ?? listing?.icon, plugin.name, 'plugin-card-icon'),
      el('div', { class: 'plugin-card-title' }, [
        el('h3', { text: plugin.name }),
        el('div', { class: 'plugin-card-meta' }, [
          publisher ? publisherLink(publisher) : null,
          el('span', { class: 'plugin-card-byline', text: byline }),
        ]),
      ]),
      toggle,
    ]),
    plugin.description ? el('p', { class: 'plugin-card-text', text: plugin.description }) : null,
    tags.length ? el('div', { class: 'plugin-tags' }, tags.map((tag) => el('span', { class: 'plugin-tag', text: tag }))) : null,
    problem ? el('p', { class: 'plugin-problem', attrs: { role: 'alert' } }, [icon('alert', 14), el('span', { text: problem })]) : null,
    plugin.enabled && plugin.effect && !engineOn ? el('p', { class: 'settings-hint', text: PLUGIN_TEXTS.engineOff }) : null,
    controls,
    custom,
    el('footer', { class: 'plugin-card-foot' }, [
      pressable('fx-ghost plugin-remove', [icon('trash', 15), el('span', { text: PLUGIN_TEXTS.remove })], async () => {
        if (await uninstallPlugin(plugin)) onRemoved();
      }, { 'aria-label': `Désinstaller ${plugin.name}` }),
    ]),
  ]);
}

// Les réglages qu'un script déclare s'affichent sous sa carte, là où on les cherche.
function pluginInlinePage(page) {
  const node = el('div', { class: 'plugin-page', attrs: { 'data-plugin': page.plugin } });
  try {
    page.render?.(node);
  } catch (error) {
    console.error(`[plugin ${page.plugin}]`, error);
    node.replaceChildren(el('p', { class: 'plugin-problem' }, [icon('alert', 14), el('span', { text: String(error?.message ?? error) })]));
  }
  return node;
}

function pluginsPage() {
  const list = el('div', { class: 'plugin-list' });
  let engineOn = getSettings().engine;
  let shown = false;
  let listings = new Map();

  function render(plugins) {
    if (!plugins.length) {
      list.replaceChildren(el('div', { class: 'plugin-empty' }, [
        el('h3', { text: PLUGIN_TEXTS.empty }),
        el('p', { class: 'settings-hint', text: PLUGIN_TEXTS.emptyHint }),
        pressable('fx-ghost', [icon('folder', 15), el('span', { text: PLUGIN_TEXTS.folder })], pluginsFolder),
      ]));
      return;
    }
    list.replaceChildren(...plugins.map((plugin, index) => {
      const card = pluginCard(plugin, engineOn, listings.get(plugin.id));
      card.style.setProperty('--index', index);
      return card;
    }));
  }

  const stop = onPluginsChange((plugins) => {
    if (shown && !list.isConnected) {
      stop();
      return;
    }
    render(plugins);
  });
  render(listPlugins());
  return {
    node: el('div', { class: 'settings-stack' }, [list, el('p', { class: 'settings-hint plugin-sandbox', text: PLUGIN_TEXTS.sandbox })]),
    headAction: pressable('fx-ghost', [icon('folder', 15), el('span', { text: PLUGIN_TEXTS.folder })], pluginsFolder),
    onShow() {
      shown = true;
      // Le catalogue complète les fiches (icône, auteur) ; sans réseau, elles restent telles quelles.
      if (listings.size) return;
      storeList().then((result) => {
        listings = new Map((result?.plugins ?? []).map((item) => [item.id, item]));
        if (listings.size) render(listPlugins());
      }).catch((error) => console.error('[plugins] catalogue', error));
    },
    sync(settings) {
      if (settings.engine === engineOn) return;
      engineOn = settings.engine;
      render(listPlugins());
    },
  };
}

const STORE_TEXTS = {
  search: 'Chercher un plugin',
  all: 'Tous',
  loading: 'Chargement du catalogue…',
  empty: 'Aucun plugin ne correspond.',
  install: 'Installer',
  update: 'Mettre à jour',
  installed: 'Installé',
  byHand: 'Ajouté à la main',
  byHandHint: 'Tu as posé ce plugin toi-même.',
  remove: 'Désinstaller',
  elsewhere: 'S’installe depuis SpotiRust sur ton téléphone.',
  edit: 'Modifier',
  editTitle: 'Modifier le plugin',
  done: 'Terminé',
  noSettings: 'Ce plugin n’a pas de réglage : il s’active ou se coupe.',
  turnOn: 'Active ce plugin pour voir ses réglages.',
  missing: 'SpotiRust n’a pas encore chargé ce plugin. Réessaie dans un instant.',
  refresh: 'Actualiser',
  contributeTitle: 'Crée ton propre plugin',
  contribute: 'Un effet audio, un bouton, un onglet ou un thème : le guide part de zéro et va jusqu’à la publication dans la Boutique, à ton nom GitHub. Tu choisis s’il marche sur PC, sur mobile ou sur les deux.',
  guide: 'Créer et publier un plugin',
};
const PLATFORM_LABELS = { 'desktop,mobile': 'PC et mobile', desktop: 'PC seulement', mobile: 'Mobile seulement' };
const platformLabel = ({ platforms }) => PLATFORM_LABELS[(platforms ?? []).join()] ?? PLATFORM_LABELS['desktop,mobile'];
const STORE_KINDS = [['effet', 'Effets audio'], ['interface', 'Interface']];

const formatInstalls = (value) => {
  const count = Math.max(0, Math.round(Number(value) || 0));
  if (count >= 10_000) return `${Math.round(count / 1000)}k`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
};

// Tous les réglages d'un plugin installé, sans quitter la Boutique : la même fiche que dans « Installés », tenue à jour.
async function editPlugin(item, onRemoved) {
  const body = el('div', { class: 'store-editor' });
  const render = (plugins) => {
    const plugin = plugins.find((entry) => entry.id === item.id);
    if (!plugin) {
      body.replaceChildren(el('p', { class: 'settings-hint', text: STORE_TEXTS.missing }));
      return;
    }
    const card = pluginCard(plugin, getSettings().engine, item, onRemoved);
    const bare = !card.querySelector('.plugin-params');
    body.replaceChildren(card, ...(bare ? [el('p', { class: 'settings-hint', text: plugin.enabled ? STORE_TEXTS.noSettings : STORE_TEXTS.turnOn })] : []));
  };
  const stop = onPluginsChange(render);
  render(listPlugins());
  await openDialog({ title: STORE_TEXTS.editTitle, body, confirmLabel: STORE_TEXTS.done, cancelLabel: null });
  stop();
}

// Une version installée à la main peut être en avance sur la boutique : ne jamais proposer de revenir en arrière.
const isNewer = (candidate, current) => candidate.localeCompare(current, 'en', { numeric: true }) > 0;

function storeCard(item, onAction) {
  const busy = el('span', { class: 'store-busy', attrs: { 'aria-hidden': 'true' } });
  // Nul quand le serveur du compteur ne répond pas : on ne montre alors rien, plutôt qu'un faux zéro.
  const installs = item.downloads ?? null;
  const outdated = item.installed && isNewer(item.version, item.installed);
  const elsewhere = !item.installed && !(item.platforms ?? ['desktop']).includes('desktop');
  const primary = elsewhere
    ? el('p', { class: 'settings-hint store-elsewhere', text: STORE_TEXTS.elsewhere })
    : !item.installed
    ? pressable('button store-action', [icon('download', 15), el('span', { text: STORE_TEXTS.install })], () => onAction('install', item))
    : outdated
      ? pressable('button store-action', [icon('download', 15), el('span', { text: STORE_TEXTS.update })], () => onAction('install', item), { title: `Passer de la version ${item.installed} à la ${item.version}` })
      : pressable('button store-action', [icon('sliders', 15), el('span', { text: STORE_TEXTS.edit })], () => editPlugin(item, () => onAction('reload', item)));
  const edit = outdated ? pressable('store-icon store-edit', [icon('sliders', 16)], () => editPlugin(item, () => onAction('reload', item)), { title: STORE_TEXTS.edit, 'aria-label': `${STORE_TEXTS.edit} ${item.name}` }) : null;
  const state = item.installed
    ? el('span', { class: 'store-installed', attrs: item.fromStore ? {} : { title: STORE_TEXTS.byHandHint } }, [icon('check', 14), el('span', { text: item.fromStore ? STORE_TEXTS.installed : STORE_TEXTS.byHand })])
    : null;
  const remove = item.installed
    ? pressable('store-icon store-remove', [icon('trash', 16)], () => onAction('remove', item), { title: STORE_TEXTS.remove, 'aria-label': `${STORE_TEXTS.remove} ${item.name}` })
    : null;
  const facts = [...(item.kinds ?? []).map((kind) => (kind === 'effet' ? PLUGIN_TEXTS.effect : PLUGIN_TEXTS.script)), platformLabel(item)].join(' · ');
  return el('article', { class: 'plugin-card store-card', attrs: { 'data-id': item.id } }, [
    pluginArt(item.image, item.name, 'store-cover'),
    state,
    el('div', { class: 'plugin-card-head' }, [
      pluginArt(item.icon, item.name, 'plugin-card-icon'),
      el('div', { class: 'plugin-card-title' }, [
        el('h3', { text: item.name }),
        el('div', { class: 'plugin-card-meta' }, [
          item.publisher ? publisherLink(item.publisher) : null,
          el('span', { class: 'plugin-card-byline', text: [item.publisher ? null : item.author, `v${item.version}`].filter(Boolean).join(' · ') }),
          installs === null ? null : el('span', { class: 'plugin-card-downloads', attrs: { title: `${installs} installation${installs > 1 ? 's' : ''} depuis la Boutique` } }, [icon('download', 12), el('span', { text: formatInstalls(installs) })]),
        ]),
      ]),
    ]),
    item.description ? el('p', { class: 'plugin-card-text', text: item.description, attrs: { title: item.description } }) : null,
    el('p', { class: 'store-facts', text: facts }),
    el('footer', { class: 'store-card-foot' }, [primary, edit, busy, remove]),
  ]);
}

function storePage() {
  const list = el('div', { class: 'plugin-list store-list', attrs: { 'aria-live': 'polite' } });
  const status = el('p', { class: 'settings-hint', text: STORE_TEXTS.loading });
  const search = el('input', { class: 'store-search', attrs: { type: 'search', placeholder: STORE_TEXTS.search, 'aria-label': STORE_TEXTS.search } });
  let kind = null;
  let items = [];
  let loaded = false;
  const chips = [[null, STORE_TEXTS.all], ...STORE_KINDS].map(([value, label]) => {
    const chip = pressable('fx-chip', [el('span', { text: label })], () => {
      kind = value;
      for (const other of chips) other.setAttribute('aria-pressed', String(other === chip));
      render();
    }, { 'aria-pressed': String(value === null) });
    return chip;
  });

  function render() {
    const query = search.value.trim().toLowerCase();
    const shown = items.filter((item) => (!kind || item.kinds?.includes(kind))
      && (!query || `${item.name} ${item.description} ${item.author} ${item.publisher ?? ''}`.toLowerCase().includes(query)));
    status.hidden = Boolean(shown.length);
    if (!shown.length && loaded) status.textContent = STORE_TEXTS.empty;
    list.replaceChildren(...shown.map((item, index) => {
      const card = storeCard(item, act);
      card.style.setProperty('--index', index);
      return card;
    }));
  }

  async function load(fresh = false) {
    const result = await storeList(fresh).catch((error) => ({ error: String(error?.message ?? error) }));
    loaded = true;
    if (result?.error) {
      items = [];
      list.replaceChildren();
      status.hidden = false;
      status.textContent = result.error;
      return;
    }
    items = result.plugins ?? [];
    render();
  }

  async function act(action, item) {
    const card = list.querySelector(`[data-id="${CSS.escape(item.id)}"]`);
    if (card?.classList.contains('is-busy')) return;
    card?.classList.add('is-busy');
    try {
      if (action === 'install') {
        const version = await storeInstall(item.id);
        notify(`${item.name} ${version} installé et activé`);
      } else if (action === 'remove') {
        await uninstallPlugin(item);
      }
    } catch (error) {
      notify(`${item.name} : ${error?.message ?? error}`);
    }
    await load();
  }

  search.addEventListener('input', render);
  return {
    node: el('div', { class: 'settings-stack' }, [
      el('div', { class: 'store-bar' }, [search, el('div', { class: 'fx-chips' }, chips)]),
      status,
      list,
      el('section', { class: 'store-create' }, [
        el('div', { class: 'store-create-text' }, [el('h3', { text: STORE_TEXTS.contributeTitle }), el('p', { text: STORE_TEXTS.contribute })]),
        pressable('button store-action', [icon('edit', 15), el('span', { text: STORE_TEXTS.guide })], openPluginGuide),
      ]),
    ]),
    headAction: pressable('fx-ghost', [icon('refresh', 15), el('span', { text: STORE_TEXTS.refresh })], () => load(true)),
    // Le catalogue se charge aussi dès qu'on cherche un réglage, pour y trouver les plugins.
    prepareSearch: () => (loaded ? null : load()),
    onShow() {
      if (!loaded) load();
    },
  };
}

function updatePage() {
  const state = el('p', { class: 'update-state', attrs: { role: 'status' } });
  const get = pressable('button', [icon('download', 16), el('span', { text: 'Installer la nouvelle version' })], () => {
    state.textContent = 'Téléchargement et vérification…';
    installUpdate().catch((error) => { state.textContent = `Mise à jour impossible : ${error.message}`; });
  });
  const refresh = icon('refresh', 15);
  const check = pressable('fx-ghost', [refresh, el('span', { text: 'Vérifier maintenant' })], () => look());
  const auto = pressable('fx-switch', [
    el('span', { class: 'fx-switch-track' }, [el('span', { class: 'fx-switch-thumb' })]),
    el('span', { class: 'fx-switch-label', text: 'Vérifier automatiquement' }),
  ], () => {
    setAutoUpdate(!autoUpdateEnabled());
    auto.setAttribute('aria-checked', String(autoUpdateEnabled()));
  }, { role: 'switch', 'aria-checked': String(autoUpdateEnabled()) });
  let looking = false;
  let looked = false;
  get.hidden = true;

  async function look() {
    if (looking) return;
    looking = true;
    looked = true;
    replay(refresh, 'is-rolling');
    state.textContent = 'Vérification…';
    const found = await checkForUpdate();
    looking = false;
    get.hidden = !found.newer;
    if (found.latest === null) state.textContent = `Version ${found.current ?? 'inconnue'}. Impossible de joindre GitHub pour l’instant.`;
    else if (found.newer) state.textContent = `Version ${found.current} installée, la ${found.latest} est disponible.`;
    else state.textContent = `Version ${found.current} : tu es à jour.`;
  }

  const node = el('div', { class: 'settings-stack' }, [
    section('Version', [state, el('div', { class: 'fx-mix' }, [get, check])]),
    section('Automatique', [switchRow({ node: auto }, 'Au lancement puis toutes les 6 heures, SpotiRust regarde s’il existe une version plus récente. Il la télécharge, vérifie son empreinte et te propose de redémarrer ; si tu refuses, elle s’installe à la fermeture. La version portable de Windows ouvre la page de téléchargement à la place.')]),
  ]);
  return { node, onShow: () => { if (!looked) look(); } };
}

// Réglages emportés d'un ordinateur à l'autre : un fichier JSON dans Téléchargements, relu à l'import.
function backupPage() {
  const exportButton = pressable('fx-chip', [icon('download', 14), el('span', { text: 'Exporter les réglages' })], async () => {
    try {
      const { file, count } = await exportSettings();
      notify(`${count} réglages enregistrés dans Téléchargements : ${file}`);
    } catch (error) {
      notify(error.message);
    }
  });
  const importButton = pressable('fx-chip', [icon('plus', 14), el('span', { text: 'Importer un fichier…' })], async () => {
    const confirmed = await openDialog({
      title: 'Remplacer les réglages ?',
      message: 'Les réglages du fichier remplacent ceux de cet ordinateur, puis l’interface redémarre : la lecture s’arrête un instant.',
      confirmLabel: 'Choisir le fichier',
    });
    if (!confirmed) return;
    try {
      const count = await importSettings();
      if (count === null) return;
      if (count === 0) {
        notify('Aucun réglage reconnu dans ce fichier.');
        return;
      }
      notify(`${count} réglages importés, redémarrage…`);
      location.reload();
    } catch (error) {
      notify(error.message);
    }
  });
  const card = section('Sauvegarde des réglages', [el('div', { class: 'fx-chips' }, [exportButton, importButton])], {
    hint: 'Effets, mix, courbes d’égaliseur, thème, raccourcis, préférences, dossiers et archives, dans un seul fichier, pour passer du Mac au PC. Aucun jeton ni identifiant n’y est écrit : la connexion Spotify et ListenBrainz se refait sur l’autre ordinateur.',
  });
  return { node: el('div', { class: 'settings-stack' }, [card]), sync() {} };
}

function storagePage() {
  const totalValue = el('span', { class: 'disk-total-value', text: '…' });
  const totalLabel = el('span', { class: 'disk-total-label', text: 'mesure en cours' });
  const bar = el('div', { class: 'disk-bar', attrs: { role: 'img', 'aria-label': 'Répartition de la place occupée' } });
  const legend = el('div', { class: 'disk-legend' });
  const list = el('div', { class: 'keys-list' });
  const keysNote = el('p', { class: 'settings-hint' });

  async function refreshDisk() {
    const disk = await request('usage_disk');
    const sizes = DISK_ITEMS.map((item) => (Number.isFinite(disk?.[item.id]) ? disk[item.id] : 0));
    const total = sizes.reduce((sum, bytes) => sum + bytes, 0);
    bar.replaceChildren(...DISK_ITEMS.map((item, index) => {
      const part = el('i', { class: `disk-part is-tone-${index + 1}` });
      part.style.flexGrow = String(total ? Math.max(sizes[index] / total, DISK_MIN_SHARE) : 1);
      return part;
    }));
    legend.replaceChildren(...DISK_ITEMS.map((item, index) => el('div', { class: 'disk-item' }, [
      el('i', { class: `disk-dot is-tone-${index + 1}` }),
      el('span', { class: 'disk-item-name', text: item.label }),
      el('span', { class: 'disk-item-size', text: formatSize(sizes[index]) }),
      el('span', { class: 'disk-item-hint', text: item.hint }),
      clearButton(item, sizes[index]),
    ])));
    totalValue.textContent = formatSize(total);
    totalLabel.textContent = `occupés sur ${THIS_DEVICE}. Aucune musique n’est stockée.`;
  }

  function clearButton(item, bytes) {
    if (!item.clear || bytes <= 0 || (item.id === 'cache' && !IS_MAC)) return null;
    const busy = item.id === 'model' && (getKaraoke().state === 'downloading' || (getSettings().karaoke ?? 0) > 0);
    const button = pressable('fx-ghost disk-clear', [icon('trash', 14), el('span', { text: item.clear.label })], async () => {
      const confirmed = await openDialog({ title: item.clear.title, message: item.clear.message, confirmLabel: item.clear.label, danger: true });
      if (!confirmed) return;
      button.setAttribute('aria-disabled', 'true');
      const done = await request('storage_clear', { what: item.id });
      if (done === false) notify('Impossible de vider maintenant, réessaie plus tard.');
      // La suppression du modèle passe par le moteur audio : on laisse au disque le temps de suivre.
      setTimeout(refreshDisk, item.id === 'model' ? 400 : 0);
    });
    if (busy) {
      button.setAttribute('aria-disabled', 'true');
      button.title = 'Désactive le karaoké avant de supprimer le modèle';
    }
    return button;
  }

  function keyRow(label, bytes, share, { onClear = null, hint = null } = {}) {
    const clear = onClear ? pressable('keys-clear', [icon('trash', 14)], onClear, { 'aria-label': `Vider : ${label}`, title: 'Vider' }) : null;
    const meter = el('i', { class: 'keys-meter' }, [el('b')]);
    meter.style.setProperty('--share', Math.min(1, Math.max(0, share)).toFixed(3));
    return el('div', { class: 'keys-row' }, [
      el('span', { class: 'keys-name' }, [el('span', { text: label }), hint ? el('span', { class: 'keys-hint', text: hint }) : null]),
      meter,
      el('span', { class: 'keys-size', text: formatSize(bytes) }),
      clear ?? el('span', { class: 'keys-clear is-empty' }),
    ]);
  }

  function refresh() {
    const keys = Object.keys(localStorage).filter((key) => key.startsWith(STORAGE_PREFIX));
    const known = new Set(STORED_ITEMS.map((item) => item.key));
    const small = keys.filter((key) => !known.has(key));
    const others = small.reduce((sum, key) => sum + sizeOf(key), 0);
    const items = STORED_ITEMS.map((item) => ({ ...item, bytes: keys.includes(item.key) ? sizeOf(item.key) : 0 })).sort((first, second) => second.bytes - first.bytes);
    const largest = Math.max(others, ...items.map((item) => item.bytes), 1);
    const rows = items.map((item) => keyRow(item.label, item.bytes, item.bytes / largest, {
      onClear: item.clearable && item.bytes > 0 ? () => {
        localStorage.removeItem(item.key);
        refresh();
      } : null,
    }));
    list.replaceChildren(...rows, keyRow('Petits réglages', others, others / largest, { hint: `${small.length} valeurs : volume, tri, dernière page…` }));
    const total = keys.reduce((sum, key) => sum + sizeOf(key), 0);
    keysNote.textContent = `${formatSize(total)} dans ${keys.length} réglages, déjà comptés dans « Données web ».`;
  }

  const reset = pressable('fx-ghost is-danger', [icon('reset', 16), el('span', { text: 'Tout réinitialiser…' })], async () => {
    const confirmed = await openDialog({
      title: 'Réinitialiser SpotiRust ?',
      message: 'Épingles, dossiers, miniatures, effets, mix et couleurs reviennent à zéro. Ton compte et tes playlists Spotify ne sont pas touchés.',
      confirmLabel: 'Réinitialiser',
      danger: true,
    });
    if (!confirmed) return;
    for (const key of Object.keys(localStorage).filter((name) => name.startsWith(STORAGE_PREFIX))) localStorage.removeItem(key);
    location.reload();
  });
  return {
    onShow() {
      refresh();
      refreshDisk();
    },
    node: el('div', { class: 'settings-stack' }, [
      section('Sur le disque', [el('p', { class: 'disk-total' }, [totalValue, totalLabel]), bar, legend]),
      section('Réglages enregistrés', [keysNote, list]),
      section('Remise à zéro', [reset], { hint: `Efface tout ce que l’app a enregistré sur ${THIS_DEVICE}.` }),
    ]),
  };
}

const PROCESS_LABELS = { app: 'SpotiRust', audio: 'Moteur audio et effets', web: 'Interface et lecteur', gpu: 'Affichage', network: 'Réseau', other: 'Autres assistants' };

// Une carte par mesure : anneau, valeur et courbe des dernières secondes.
function gauge(label) {
  const arc = svg('circle', { class: 'gauge-arc', cx: GAUGE_CENTER, cy: GAUGE_CENTER, r: GAUGE_RADIUS, pathLength: 1 });
  const ring = svg('svg', { class: 'gauge-ring', viewBox: `0 0 ${GAUGE_CENTER * 2} ${GAUGE_CENTER * 2}`, 'aria-hidden': 'true' }, [
    svg('circle', { class: 'gauge-track', cx: GAUGE_CENTER, cy: GAUGE_CENTER, r: GAUGE_RADIUS }),
    arc,
  ]);
  const area = svg('polygon', { class: 'spark-area' });
  const line = svg('polyline', { class: 'spark-line' });
  const spark = svg('svg', { class: 'spark', viewBox: `0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' }, [area, line]);
  const value = el('span', { class: 'gauge-value', text: '…' });
  const hint = el('span', { class: 'gauge-hint' });
  const node = el('div', { class: 'gauge' }, [
    el('span', { class: 'gauge-label', text: label }),
    el('div', { class: 'gauge-dial' }, [ring, value]),
    hint,
    spark,
  ]);
  const samples = [];

  function show(text, share, note, sample) {
    value.textContent = text;
    hint.textContent = note;
    arc.style.strokeDashoffset = String(1 - Math.min(1, Math.max(0, share)));
    samples.push(sample);
    if (samples.length > SPARK_POINTS) samples.shift();
    const top = Math.max(...samples, Number.EPSILON);
    const step = SPARK_WIDTH / (SPARK_POINTS - 1);
    const start = (SPARK_POINTS - samples.length) * step;
    const points = samples.map((entry, index) => `${(start + index * step).toFixed(1)},${(SPARK_HEIGHT - SPARK_PAD - (entry / top) * (SPARK_HEIGHT - SPARK_PAD * 2)).toFixed(1)}`);
    line.setAttribute('points', points.join(' '));
    area.setAttribute('points', `${start.toFixed(1)},${SPARK_HEIGHT} ${points.join(' ')} ${SPARK_WIDTH},${SPARK_HEIGHT}`);
  }

  return { node, show };
}

function resourcesPage() {
  const memory = gauge('Mémoire vive');
  const cpu = gauge('Processeur');
  const gpu = gauge('Carte graphique');
  const list = el('div', { class: 'proc-list' });
  const number = (value) => (Number.isFinite(value) ? value : 0);

  async function refresh() {
    const live = await request('usage_live');
    const used = number(live?.memory);
    const load = number(live?.cpu);
    const cores = Math.max(1, number(live?.cores));
    memory.show(formatSize(used), live?.memoryTotal ? used / live.memoryTotal : 0, live?.memoryTotal ? `sur ${formatSize(live.memoryTotal)} du Mac` : '', used);
    cpu.show(`${decimal(load)} %`, load / (cores * FULL_LOAD), `100 % = un cœur, ${cores} cœurs`, load);
    if (Number.isFinite(live?.gpuLoad)) gpu.show(`${live.gpuLoad} %`, live.gpuLoad / FULL_LOAD, 'tout le Mac, pas seulement l’app', live.gpuLoad);
    else gpu.show('—', 0, 'mesure indisponible', 0);
    const entries = Array.isArray(live?.list) ? live.list : [];
    const largest = Math.max(...entries.map((entry) => number(entry.memory)), 1);
    list.replaceChildren(...entries.map((entry) => {
      const meter = el('i', { class: 'keys-meter' }, [el('b')]);
      meter.style.setProperty('--share', (number(entry.memory) / largest).toFixed(3));
      const count = number(entry.count) > 1 ? ` × ${entry.count}` : '';
      return el('div', { class: 'proc-row' }, [
        el('span', { class: 'keys-name', text: `${PROCESS_LABELS[entry.kind] ?? PROCESS_LABELS.other}${count}` }),
        meter,
        el('span', { class: 'keys-size', text: formatSize(number(entry.memory)) }),
        el('span', { class: 'keys-size proc-cpu', text: `${decimal(number(entry.cpu))} %` }),
      ]);
    }));
  }

  const node = el('div', { class: 'settings-stack' }, [
    section('En direct', [el('div', { class: 'gauge-grid' }, [memory.node, cpu.node, gpu.node])]),
    section('Par processus', [list], { hint: 'L’app tourne en plusieurs processus, comptés ensemble comme dans le Moniteur d’activité. Le moteur audio vit dans SpotiRust : sa part en est retirée.' }),
  ]);
  // La mesure ne tourne que page affichée et fenêtre visible, et s'arrête quand les réglages quittent l'écran.
  let shown = false;
  const timer = setInterval(() => {
    if (node.isConnected) {
      shown = true;
      if (!node.hidden && !document.hidden) refresh();
    } else if (shown || !document.querySelector('.settings')) clearInterval(timer);
  }, USAGE_REFRESH_MS);
  return { node, onShow: refresh };
}

const keycaps = (keys) => el('span', { class: 'keys-combo' }, keys.map((key) => el('kbd', { class: 'keycap', text: key })));

const BINDING_HINT = 'Appuie sur les touches…';
const BINDING_NONE = 'Aucune';
const BINDING_HELP = 'Clique sur un raccourci puis appuie sur la nouvelle combinaison. Échap annule, Retour arrière le retire.';

function shortcutsPage() {
  const rows = new Map();
  const status = el('p', { class: 'keys-hint shortcut-status', attrs: { 'aria-live': 'polite' } });
  const reset = el('button', { class: 'button is-ghost', text: 'Rétablir les raccourcis par défaut', attrs: { type: 'button' } });
  let listening = null;

  const paint = (shortcut) => {
    const keys = keysOf(comboFor(shortcut.id));
    const button = rows.get(shortcut.id);
    button.classList.remove('is-listening');
    button.replaceChildren(keys.length ? keycaps(keys) : el('span', { class: 'shortcut-none', text: BINDING_NONE }));
    reset.disabled = !isCustom();
  };

  function stop() {
    if (!listening) return;
    document.removeEventListener('keydown', listening.onKey, true);
    document.body.classList.remove('is-binding');
    if (rows.get(listening.shortcut.id).isConnected) paint(listening.shortcut);
    listening = null;
  }

  function listen(shortcut) {
    stop();
    const button = rows.get(shortcut.id);
    const onKey = (event) => {
      // La page a été quittée pendant la saisie : on rend le clavier à l'app.
      if (!button.isConnected) {
        stop();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        stop();
        return;
      }
      const combo = event.key === 'Backspace' || event.key === 'Delete' ? null : comboOf(event);
      // Une touche de modification seule ne finit pas la saisie : on attend la touche qui l'accompagne.
      if (combo === null && event.key !== 'Backspace' && event.key !== 'Delete') return;
      try {
        const taken = combo === null ? clearShortcut(shortcut.id) : assign(shortcut.id, combo);
        status.textContent = taken ? `« ${taken.label} » n’a plus de raccourci : sa combinaison vient d’être reprise.` : '';
        if (taken) paint(taken);
      } catch (error) {
        status.textContent = error.message;
      }
      stop();
    };
    listening = { shortcut, onKey };
    document.body.classList.add('is-binding');
    document.addEventListener('keydown', onKey, true);
    button.classList.add('is-listening');
    button.replaceChildren(el('span', { class: 'shortcut-none', text: BINDING_HINT }));
  }

  const editable = (shortcut) => {
    const button = el('button', { class: 'shortcut-bind', attrs: { type: 'button', 'aria-label': `Modifier le raccourci : ${shortcut.label}` }, on: { click: () => (listening?.shortcut === shortcut ? stop() : listen(shortcut)), blur: () => listening?.shortcut === shortcut && stop() } });
    rows.set(shortcut.id, button);
    return el('div', { class: 'shortcut-row' }, [el('span', { class: 'keys-name' }, [el('span', { text: shortcut.label })]), button]);
  };
  const fixed = (item) => el('div', { class: 'shortcut-row' }, [
    el('span', { class: 'keys-name' }, [el('span', { text: item.label }), item.note ? el('span', { class: 'keys-hint', text: item.note }) : null]),
    el('span', { class: 'shortcut-keys' }, [keycaps(item.keys)]),
  ]);

  const titles = [...new Set(SHORTCUTS.map((shortcut) => shortcut.group))];
  const groups = titles.map((title) => section(title, [el('div', { class: 'shortcut-list' }, SHORTCUTS.filter((shortcut) => shortcut.group === title).map(editable))]));
  SHORTCUTS.forEach(paint);
  reset.addEventListener('click', () => {
    stop();
    resetAll();
    status.textContent = 'Raccourcis par défaut rétablis.';
    SHORTCUTS.forEach(paint);
  });
  return {
    node: el('div', { class: 'settings-stack' }, [
      el('p', { class: 'keys-hint', text: BINDING_HELP }),
      ...groups,
      section('Fixes', [el('div', { class: 'shortcut-list' }, FIXED_SHORTCUTS.map(fixed))]),
      el('div', { class: 'shortcut-foot' }, [reset, status]),
    ]),
  };
}

function switchControl(label, read, write) {
  const node = pressable('fx-switch', [
    el('span', { class: 'fx-switch-track' }, [el('span', { class: 'fx-switch-thumb' })]),
    el('span', { class: 'fx-switch-label', text: label }),
  ], () => {
    write(!read());
    node.setAttribute('aria-checked', String(read()));
  }, { role: 'switch', 'aria-checked': String(read()) });
  return { node };
}

function deskPage() {
  const tray = switchControl(IS_MAC ? 'Lecteur dans la barre des menus' : 'Lecteur dans la zone de notification', () => readDeskPrefs().tray, (on) => writeDeskPrefs({ tray: on }));
  const hotkeys = switchControl('Raccourcis globaux', () => readDeskPrefs().hotkeys, (on) => writeDeskPrefs({ hotkeys: on }));
  const list = el('div', { class: 'shortcut-list' }, GLOBAL_SHORTCUTS.map((item) => el('div', { class: 'shortcut-row' }, [
    el('span', { class: 'keys-name' }, [el('span', { text: item.label })]),
    el('span', { class: 'shortcut-keys' }, [keycaps([...GLOBAL_PREFIX, item.key])]),
  ])));
  return {
    node: el('div', { class: 'settings-stack' }, [
      section('Barre', [switchRow(tray, IS_MAC ? 'Une note dans la barre des menus : titre en cours, lecture, titre suivant ou précédent et like, sans ouvrir la fenêtre.' : 'Une note près de l’horloge : titre en cours, lecture, titre suivant ou précédent et like, sans ouvrir la fenêtre.')]),
      section('Raccourcis globaux', [switchRow(hotkeys, 'Actifs même quand une autre app est au premier plan. Une combinaison déjà prise par une autre app reste à celle-ci.'), list]),
    ]),
  };
}

const SINCE = new Intl.RelativeTimeFormat('fr-FR', { numeric: 'auto' });
function sinceText(at) {
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 60) return SINCE.format(-minutes, 'minute');
  const hours = Math.round(minutes / 60);
  return hours < 48 ? SINCE.format(-hours, 'hour') : SINCE.format(-Math.round(hours / 24), 'day');
}

function listenbrainzPage() {
  const state = el('p', { class: 'update-state', attrs: { role: 'status' } });
  const historyState = el('p', { class: 'settings-hint', attrs: { role: 'status' } });
  const link = pressable('button', [icon('user', 16), el('span', { text: 'Relier mon compte' })], async () => {
    const reply = await askListenbrainzLink();
    if (reply && !reply.error) {
      paint(reply);
      fetchHistory();
    }
  });
  const unlink = pressable('fx-ghost', [icon('logout', 15), el('span', { text: 'Délier' })], () => {
    logoutListenbrainz();
    paint({ user: null });
  });
  const scrobble = switchControl('Envoyer mes écoutes', () => readListenbrainzPrefs().scrobble, (on) => writeListenbrainzPrefs({ scrobble: on }));
  const forget = pressable('fx-ghost', [icon('trash', 15), el('span', { text: 'Oublier les écoutes récupérées' })], () => {
    forgetListenbrainzHistory();
    paintHistory();
  });
  const history = section('Écoutes hors de SpotiRust', [historyState, el('div', { class: 'fx-mix' }, [forget])], {
    hint: 'Pour compter aussi ce que tu écoutes sur ton téléphone : sur listenbrainz.org, ouvre Réglages › Music services et connecte Spotify. SpotiRust récupère ensuite ces écoutes toutes les 6 heures, sans compter deux fois une même écoute.',
  });

  const lovedState = el('p', { class: 'settings-hint', attrs: { role: 'status' } });
  const loved = section('Likes envoyés', [lovedState], { hint: 'Tes likes disent à ListenBrainz ce que tu aimes, pour mieux choisir ses recommandations. Un titre absent de sa base musicale est ignoré.' });
  const recoState = el('p', { class: 'settings-hint', attrs: { role: 'status' } });
  const recoList = el('div', { class: 'fx-mix' });
  const reco = section('Recommandations', [recoState, recoList], { hint: 'ListenBrainz calcule chaque semaine des playlists pour toi (Weekly Jams, Weekly Exploration) à partir de tes écoutes. Il en faut quelques semaines avant les premières.' });

  async function paintLoved() {
    const stats = await lovedStats();
    if (!stats) {
      lovedState.textContent = 'Tes 100 derniers likes partiront dans les minutes qui suivent le démarrage.';
      return;
    }
    const first = stats.sent === null ? 'Tes 100 derniers likes ont été envoyés' : `${stats.sent} de tes 100 derniers likes envoyés, ${stats.unknown} introuvables`;
    const since = stats.since ? `, puis ${stats.since} depuis` : '';
    lovedState.textContent = `${first} ${sinceText(stats.at)}${since}. Chaque nouveau like part tout de suite.`;
  }

  async function paintReco() {
    recoState.textContent = 'Lecture…';
    const reply = await listenbrainzRecommendations();
    const playlists = reply?.playlists ?? [];
    if (reply?.error) {
      recoState.textContent = `Recommandations indisponibles (${reply.error}).`;
    } else if (playlists.length === 0) {
      recoState.textContent = 'Pas encore de recommandations : ListenBrainz les prépare une fois qu’il a assez de tes écoutes.';
    } else {
      recoState.textContent = `${playlists.length} playlist${playlists.length > 1 ? 's' : ''} prête${playlists.length > 1 ? 's' : ''} pour toi :`;
    }
    recoList.replaceChildren(...playlists.map((playlist) => pressable('fx-ghost', [icon('link', 15), el('span', { text: playlist.title || 'Playlist' })], () => openListenbrainzPlaylist(playlist.id))));
  }

  function paint(account) {
    const linked = Boolean(account?.user);
    loved.hidden = !linked;
    reco.hidden = !linked;
    if (linked) {
      paintLoved();
      paintReco().catch((error) => {
        recoState.textContent = `Recommandations indisponibles (${error.name}).`;
      });
    }
    const problem = account?.problem ? ` ${problemText(account.problem)}` : '';
    state.textContent = linked ? `Relié au compte ${account.user}.${problem}` : 'Pas encore relié. Le compte est gratuit, et chaque utilisateur relie le sien.';
    link.hidden = linked;
    unlink.hidden = !linked;
    history.hidden = !linked;
  }

  function paintHistory() {
    const count = listenbrainzHistorySize();
    const syncedAt = listenbrainzSyncedAt();
    const when = syncedAt ? `, mise à jour ${sinceText(syncedAt)}` : '';
    historyState.textContent = count ? `${count.toLocaleString('fr-FR')} écoutes récupérées${when}.` : `Aucune écoute en dehors de SpotiRust pour l’instant${when}.`;
    forget.hidden = !count;
  }

  async function fetchHistory() {
    historyState.textContent = 'Récupération des écoutes…';
    try {
      await syncListenbrainz();
    } catch (error) {
      historyState.textContent = error.message;
      return;
    }
    paintHistory();
  }

  paintHistory();
  const node = el('div', { class: 'settings-stack' }, [
    section('Compte', [state, el('div', { class: 'fx-mix' }, [link, unlink])]),
    section('Envoi', [switchRow(scrobble, 'Chaque titre écouté plus de la moitié de sa durée, ou 4 minutes, est ajouté à ton profil ListenBrainz.')]),
    loved,
    reco,
    history,
  ]);
  return {
    node,
    onShow: () => listenbrainzState().then((account) => {
      paint(account);
      paintHistory();
    }),
  };
}

const SETTINGS_GROUPS = [
  { id: 'sound', label: 'Son' },
  { id: 'look', label: 'Apparence' },
  { id: 'keys', label: IS_MAC ? 'Clavier et trackpad' : 'Clavier' },
  { id: 'plugins', label: 'Plugins' },
  { id: 'storage', label: 'Données' },
  { id: 'account', label: 'Compte' },
];
const TREE_ROW = 34;
let lastSettingsPage = { group: SETTINGS_GROUPS[0].id, index: 0 };

function settingsPages(onLogout, profile) {
  return {
    sound: [
      { title: 'Lecture', intro: 'Vitesse de lecture, hauteur et jauges de la barre de lecture.', ...playbackPage() },
      { title: 'Effets', intro: 'Graves, réverbération, écho, 8D et filtre, appliqués en direct.', ...effectsPage() },
      { title: 'Égaliseur', intro: 'Le niveau de chaque bande, des courbes prêtes et une par sortie audio.', ...equalizerPage() },
      { title: 'Mix', intro: 'Des ensembles d’effets prêts à l’emploi, et les tiens.', ...mixPage() },
      { title: 'Moteur audio', intro: 'L’état du moteur qui applique les effets au son du lecteur.', ...enginePage() },
    ],
    look: [
      { title: 'Couleurs', intro: 'L’accent et l’ambiance de toute l’interface.', ...appearancePage() },
      { title: 'Plein écran', intro: 'L’affichage plein écran de la pochette et des paroles : fond, pulsation, taille du texte.', ...stagePage() },
      ...(IS_LINUX ? [] : [{ title: 'Pastille de titre', intro: 'L’annonce du titre en cours, en haut à droite de l’écran, même quand SpotiRust est en arrière-plan.', ...toastPage() }]),
    ],
    keys: [
      { title: 'Raccourcis', intro: 'Les touches qui pilotent SpotiRust. Elles sont ignorées pendant que tu écris dans un champ.', ...shortcutsPage() },
      ...(IS_LINUX ? [] : [{ title: 'Hors de la fenêtre', intro: 'Piloter la lecture sans revenir dans SpotiRust.', ...deskPage() }]),
      ...(IS_MAC ? [{ title: 'Retour haptique', intro: 'Le trackpad répond sous ton doigt quand tu utilises l’interface, et peut vibrer avec la musique.', ...hapticPage() }] : []),
    ],
    plugins: [
      { title: 'Installés', intro: 'Tes effets et fonctions en plus. Un fichier modifié est rechargé aussitôt.', ...pluginsPage() },
      { title: 'Boutique', intro: 'Les plugins publiés par la communauté, vérifiés et compilés depuis leur code source.', ...storePage() },
    ],
    storage: [
      { title: 'Stockage', intro: `Ce que SpotiRust garde sur ${THIS_DEVICE}, et de quoi le vider.`, ...storagePage() },
      { title: 'Sauvegarde', intro: 'Exporter tes réglages dans un fichier, et les reprendre sur un autre ordinateur.', ...backupPage() },
      { title: 'Mise à jour', intro: 'La version installée et la dernière publiée.', ...updatePage() },
      { title: 'Ressources', intro: `Ce que SpotiRust consomme en ce moment : mémoire${IS_MAC ? ', processeur et carte graphique' : ' et processeur'}.`, ...resourcesPage() },
    ],
    account: [
      { title: 'Session', intro: 'Le compte Spotify relié à cette app.', ...accountPage(onLogout, profile) },
      { title: 'App Spotify', intro: 'L’app développeur Spotify par laquelle passent la connexion et les requêtes.', ...spotifyAppsPage() },
      { title: 'ListenBrainz', intro: 'Envoyer tes écoutes à ListenBrainz et fusionner tout ton historique avec celui de SpotiRust.', ...listenbrainzPage() },
    ],
  };
}

function equalizerPage() {
  const equalizer = equalizerSection();
  const perOutput = outputEqSection();
  return combine(el('div', { class: 'settings-stack' }, [equalizer.node, perOutput.node]), [equalizer, perOutput]);
}

function combineStack(control) {
  return { node: el('div', { class: 'settings-stack' }, [control.node]), sync: control.sync };
}

// Menu en arbre des paramètres, toujours déplié : chaque catégorie part d'un tronc, ses pages en sont les branches.
function settingsTree(groups, onPick) {
  const entries = SETTINGS_GROUPS.map(({ id, label }) => {
    const leaves = groups[id].map((entry, index) => pressable('tree-leaf', [el('span', { text: entry.title })], () => onPick(id, index)));
    const head = pressable('tree-head', [el('span', { class: 'tree-mark' }), el('span', { text: label })], () => onPick(id, 0));
    return { id, head, leaves, node: el('div', { class: 'tree-group' }, [head, el('div', { class: 'tree-leaves' }, leaves)]) };
  });

  function show(groupId, leafIndex) {
    for (const entry of entries) {
      const open = entry.id === groupId;
      entry.head.setAttribute('aria-current', String(open));
      entry.leaves.forEach((leaf, index) => {
        leaf.classList.toggle('is-active', open && index === leafIndex);
        leaf.classList.toggle('is-above', open && index < leafIndex);
      });
    }
  }

  const node = el('nav', { class: 'settings-tree', attrs: { 'aria-label': 'Catégories des paramètres' } }, entries.map((entry) => entry.node));
  node.style.setProperty('--tree-row', `${TREE_ROW}px`);
  return { node, show };
}

// Comparaison insensible aux accents et à la casse, pour la recherche dans les réglages.
const SEARCHED_CARDS = '.settings-section, .plugin-card';
const MAX_SEARCH_HITS = 40;
const settingsPlain = (text) => String(text ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

// Paramètres : catégories à gauche, une seule page affichée à droite.
export function renderSettings(view, { onLogout, tab = null, page: startPage = 0, profile = null } = {}) {
  const groups = settingsPages(onLogout, profile);
  const pages = Object.values(groups).flat();
  const kind = el('div', { class: 'settings-page-kind' });
  const title = el('h1', { class: 'settings-page-title' });
  const intro = el('p', { class: 'settings-page-intro' });
  const body = el('div', { class: 'settings-page-body' }, pages.map((entry) => entry.node));
  const headAction = el('div', { class: 'settings-page-action' });
  const page = el('div', { class: 'settings-page' }, [el('header', { class: 'settings-page-head' }, [kind, el('div', { class: 'settings-page-title-row' }, [title, headAction]), intro]), body]);

  function pick(id, index) {
    const target = groups[id]?.[index] ?? groups[id]?.[0];
    if (!target) return;
    lastSettingsPage = { group: id, index: groups[id].indexOf(target) };
    for (const entry of pages) entry.node.hidden = entry !== target;
    target.onShow?.();
    kind.textContent = SETTINGS_GROUPS.find((entry) => entry.id === id).label;
    title.textContent = target.title;
    intro.textContent = target.intro;
    headAction.replaceChildren(...(target.headAction ? [target.headAction] : []));
    tree.show(id, lastSettingsPage.index);
    replay(page, 'is-entering');
    page.scrollTo({ top: 0 });
  }

  const tree = settingsTree(groups, pick);

  // Recherche globale : chaque carte de chaque page, avec le texte qu'elle affiche au moment où on cherche.
  const searchInput = el('input', { class: 'settings-search-input', attrs: { type: 'search', placeholder: 'Rechercher', 'aria-label': 'Chercher un réglage ou un plugin', spellcheck: 'false', autocomplete: 'off' } });
  const searchField = el('div', { class: 'settings-search' }, [icon('search', 16), searchInput]);
  const results = el('div', { class: 'settings-search-results', attrs: { hidden: 'hidden' } });

  function searchHits(words) {
    const hits = [];
    const matches = (text) => words.every((word) => text.includes(word));
    for (const { id, label } of SETTINGS_GROUPS) {
      (groups[id] ?? []).forEach((entry, index) => {
        const pageTitle = settingsPlain(entry.title);
        const cards = [...entry.node.querySelectorAll(SEARCHED_CARDS)]
          .filter((card) => !card.hidden && !card.querySelector(SEARCHED_CARDS) && matches(settingsPlain(card.textContent)));
        if (matches(settingsPlain(`${entry.title} ${entry.intro}`)) || (!cards.length && matches(settingsPlain(entry.node.textContent)))) {
          hits.push({ id, index, title: entry.title, place: label, card: null, rank: matches(pageTitle) ? 0 : 2 });
        }
        for (const card of cards) {
          const cardTitle = card.querySelector('.section-title, h3')?.textContent || entry.title;
          hits.push({ id, index, title: cardTitle, place: `${label} · ${entry.title}`, card, rank: matches(settingsPlain(cardTitle)) ? 1 : 3 });
        }
      });
    }
    return hits.sort((first, second) => first.rank - second.rank).slice(0, MAX_SEARCH_HITS);
  }

  function openHit(hit) {
    searchInput.value = '';
    runSearch();
    pick(hit.id, hit.index);
    if (!hit.card?.isConnected) return;
    hit.card.scrollIntoView({ block: 'center' });
    replay(hit.card, 'is-found');
  }

  function runSearch() {
    const typed = searchInput.value.trim();
    const words = settingsPlain(typed).split(/\s+/).filter(Boolean);
    tree.node.hidden = words.length > 0;
    results.hidden = words.length === 0;
    if (!words.length) {
      results.replaceChildren();
      return;
    }
    const hits = searchHits(words);
    results.replaceChildren(...(hits.length
      ? hits.map((hit) => pressable('settings-search-hit', [
        el('span', { class: 'settings-search-hit-title', text: hit.title }),
        el('span', { class: 'settings-search-hit-group', text: hit.place }),
      ], () => openHit(hit)))
      : [el('p', { class: 'settings-search-empty', text: `Aucun réglage pour « ${typed} »` })]));
  }
  searchInput.addEventListener('input', runSearch);
  searchInput.addEventListener('focus', () => {
    for (const entry of pages) entry.prepareSearch?.()?.then(() => { if (searchInput.value) runSearch(); });
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && searchInput.value) {
      event.stopPropagation();
      searchInput.value = '';
      runSearch();
    }
  });

  const root = el('div', { class: 'settings' }, [
    el('aside', { class: 'settings-side' }, [el('div', { class: 'settings-side-title', text: 'Paramètres' }), searchField, results, tree.node]),
    page,
  ]);
  view.replaceChildren(root);
  if (SETTINGS_GROUPS.some((entry) => entry.id === tab)) pick(tab, startPage);
  else pick(lastSettingsPage.group, lastSettingsPage.index);
  return subscribe((settings, status) => {
    for (const entry of pages) entry.sync?.(settings, status);
  });
}

const meterHeight = (level, band) => Math.min(1, Math.max(METER_FLOOR, Math.sqrt(level * METER_BOOSTS[band])));
let metersLive = false;

function paintMeters(levels) {
  if (document.hidden) return;
  const live = levels.some((level) => level > 0);
  if (live !== metersLive) {
    metersLive = live;
    document.documentElement.classList.toggle('has-levels', live);
    if (!live) {
      for (const bar of document.querySelectorAll('.bars i[style]')) bar.removeAttribute('style');
    }
  }
  if (!live) return;
  for (const bars of document.querySelectorAll(METER_TARGETS)) {
    for (let band = 0; band < bars.children.length; band += 1) {
      const transform = `scaleY(${meterHeight(levels[band], band).toFixed(2)})`;
      if (bars.children[band].style.transform !== transform) bars.children[band].style.transform = transform;
    }
  }
}

// Plusieurs relevés entre deux images n'en dessinent qu'un.
let pendingLevels = null;
onLevels((levels) => {
  if (!pendingLevels) {
    requestAnimationFrame(() => {
      const latest = pendingLevels;
      pendingLevels = null;
      paintMeters(latest);
    });
  }
  pendingLevels = levels;
});
player.subscribe((state) => setPlaying(Boolean(state.track) && !state.paused && !state.remote));
