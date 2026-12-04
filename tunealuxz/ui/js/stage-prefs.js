// Réglages du plein écran (pochette et paroles), gardés sur ce Mac.
const STORAGE_KEY = 'spotirust.stage';

export const BACKDROP_COVER = 'cover';
const BACKDROP_PLAIN = 'plain';
export const BACKDROPS = [
  { id: BACKDROP_COVER, label: 'Pochette floue' },
  { id: BACKDROP_PLAIN, label: 'Uni' },
];
export const TEXT_SIZES = [
  { id: 'small', label: 'Petit', scale: 0.82 },
  { id: 'normal', label: 'Normal', scale: 1 },
  { id: 'large', label: 'Grand', scale: 1.2 },
];
export const STAGE_RANGES = {
  pulseLevel: { min: 0.1, max: 1, neutral: 0.5, step: 0.05 },
  dim: { min: 0.3, max: 0.9, neutral: 0.6, step: 0.05 },
};

const DEFAULTS = { pulse: true, pulseLevel: STAGE_RANGES.pulseLevel.neutral, backdrop: BACKDROP_COVER, dim: STAGE_RANGES.dim.neutral, textSize: 'normal', windowFull: false };

const within = (value, { min, max }, fallback) => (Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback);
const oneOf = (value, list, fallback) => (list.some((entry) => entry.id === value) ? value : fallback);

function sanitize(raw) {
  const stored = raw && typeof raw === 'object' ? raw : {};
  return {
    pulse: typeof stored.pulse === 'boolean' ? stored.pulse : DEFAULTS.pulse,
    pulseLevel: within(stored.pulseLevel, STAGE_RANGES.pulseLevel, DEFAULTS.pulseLevel),
    backdrop: oneOf(stored.backdrop, BACKDROPS, DEFAULTS.backdrop),
    dim: within(stored.dim, STAGE_RANGES.dim, DEFAULTS.dim),
    textSize: oneOf(stored.textSize, TEXT_SIZES, DEFAULTS.textSize),
    windowFull: typeof stored.windowFull === 'boolean' ? stored.windowFull : DEFAULTS.windowFull,
  };
}

export function readStagePrefs() {
  try {
    return sanitize(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    return { ...DEFAULTS };
  }
}

export function writeStagePrefs(patch) {
  const next = sanitize({ ...readStagePrefs(), ...patch });
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

export const resetStagePrefs = () => writeStagePrefs(DEFAULTS);
export const textScaleOf = (prefs) => TEXT_SIZES.find((size) => size.id === prefs.textSize).scale;
