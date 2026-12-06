import { log } from './bridge.js';

// Couleurs de l'interface choisies par l'utilisateur : une couleur d'accent et une ambiance de fond.
const STORAGE_KEY = 'spotirust.theme';
const HEX = /^#[0-9a-f]{6}$/i;
const DARK_INK = '#14171a';
const LIGHT_INK = '#f4f6f1';
const INK_SWITCH = 0.45;
const LUMA = [0.2126, 0.7152, 0.0722];

export const ACCENTS = [
  { label: 'Vert acide', color: '#c6f04d' },
  { label: 'Corail', color: '#ff7a59' },
  { label: 'Moutarde', color: '#f2c14e' },
  { label: 'Bleu canard', color: '#4fb3bf' },
  { label: 'Ciel', color: '#7cc4ff' },
  { label: 'Rose', color: '#f0a6b8' },
  { label: 'Papier', color: '#eef1ea' },
];

export const BASES = [
  { id: 'nuit', label: 'Nuit', bg: '#0d0f11', panel: '#181b1f', raised: '#21252a', line: '#2c3137' },
  { id: 'encre', label: 'Encre', bg: '#0b0e14', panel: '#141926', raised: '#1c2333', line: '#283044' },
  { id: 'foret', label: 'Forêt', bg: '#0b100d', panel: '#141c17', raised: '#1c2620', line: '#28352d' },
  { id: 'braise', label: 'Braise', bg: '#110d0c', panel: '#1d1614', raised: '#281e1b', line: '#382b27' },
  { id: 'noir', label: 'Noir pur', bg: '#000000', panel: '#0f0f10', raised: '#191a1b', line: '#262729' },
];

export const CUSTOM_BASE = 'custom';
// Le texte reste clair : une couleur de fond libre est ramenée à cette luminance, seule sa teinte est gardée.
const CUSTOM_BG_LUMA = 0.03;
const CUSTOM_LIFTS = { bg: 0, panel: 0.05, raised: 0.09, line: 0.14 };
const CUSTOM_TINT_SHARE = 0.45;

const DEFAULT_THEME = { accent: ACCENTS[0].color, base: BASES[0].id, baseColor: null, fromCover: false };
// Couleurs tirées de la pochette en cours, posées par-dessus le thème choisi tant que l'option est active.
let coverColors = null;

const isBase = (id, baseColor) => BASES.some((base) => base.id === id) || (id === CUSTOM_BASE && Boolean(baseColor));

export const channelsOf = (hex) => [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16) / 255);

export function readTheme() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    const baseColor = HEX.test(stored?.baseColor ?? '') ? stored.baseColor.toLowerCase() : null;
    return {
      accent: HEX.test(stored?.accent ?? '') ? stored.accent.toLowerCase() : DEFAULT_THEME.accent,
      base: isBase(stored?.base, baseColor) ? stored.base : DEFAULT_THEME.base,
      baseColor,
      fromCover: stored?.fromCover === true,
    };
  } catch {
    return { ...DEFAULT_THEME };
  }
}

const luminanceOf = (channels) => channels.reduce((sum, channel, index) => sum + channel * LUMA[index], 0);
const toHex = (channels) => `#${channels.map((channel) => Math.round(Math.min(Math.max(channel, 0), 1) * 255).toString(16).padStart(2, '0')).join('')}`;

function customBase(color) {
  const channels = channelsOf(color);
  const luminance = luminanceOf(channels);
  const dark = channels.map((channel) => channel * (luminance > CUSTOM_BG_LUMA ? CUSTOM_BG_LUMA / luminance : 1));
  const peak = Math.max(...channels, 0.001);
  const shade = (lift) => toHex(dark.map((channel, index) => channel + lift * (1 - CUSTOM_TINT_SHARE + CUSTOM_TINT_SHARE * channels[index] / peak)));
  return { id: CUSTOM_BASE, label: 'Autre couleur', bg: shade(CUSTOM_LIFTS.bg), panel: shade(CUSTOM_LIFTS.panel), raised: shade(CUSTOM_LIFTS.raised), line: shade(CUSTOM_LIFTS.line) };
}

export const baseOf = (theme) => (theme.base === CUSTOM_BASE && theme.baseColor ? customBase(theme.baseColor) : BASES.find((base) => base.id === theme.base) ?? BASES[0]);

export function applyTheme(stored = readTheme()) {
  const theme = stored.fromCover && coverColors ? { ...stored, accent: coverColors.accent, base: CUSTOM_BASE, baseColor: coverColors.base } : stored;
  const base = baseOf(theme);
  const luminance = luminanceOf(channelsOf(theme.accent));
  const style = document.documentElement.style;
  style.setProperty('--accent', theme.accent);
  style.setProperty('--accent-ink', luminance > INK_SWITCH ? DARK_INK : LIGHT_INK);
  for (const name of ['bg', 'panel', 'raised', 'line']) style.setProperty(`--${name}`, base[name]);
}

export function setCoverColors(colors) {
  coverColors = colors && HEX.test(colors.accent) && HEX.test(colors.base) ? colors : null;
  const theme = readTheme();
  if (theme.fromCover) applyTheme(theme);
}

export function writeTheme(patch) {
  const theme = { ...readTheme(), ...patch };
  if (!HEX.test(theme.accent) || !isBase(theme.base, HEX.test(theme.baseColor ?? '') ? theme.baseColor : null)) return readTheme();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(theme));
  } catch (error) {
    log(`thème non enregistré : ${error.name}`);
  }
  applyTheme(theme);
  return theme;
}
