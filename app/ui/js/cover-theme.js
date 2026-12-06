import { log } from './bridge.js';
import * as player from './player.js';
import { setCoverColors } from './theme.js';

// Couleurs de l'interface tirées de la pochette en cours : une teinte vive pour l'accent, la teinte dominante pour le fond.
const SAMPLE = 32;
const BUCKET_SHIFT = 5;
// Sous ce seuil, un pixel est trop sombre pour donner une couleur.
const MIN_BRIGHTNESS = 0.18;
// L'accent doit rester lisible sur un fond sombre, quelle que soit la pochette.
const ACCENT_MIN_LIGHTNESS = 0.6;
const ACCENT_MAX_LIGHTNESS = 0.78;
const ACCENT_MIN_SATURATION = 0.45;
const CACHE_MAX = 60;
// Pochette en noir et blanc : un accent gris contraste mal, il passe en blanc pur.
const PURE_WHITE = '#ffffff';
const GREY_FALLBACK = { accent: PURE_WHITE, base: '#20242a' };

const cache = new Map();
let shownUrl = null;

const toHex = (channels) => `#${channels.map((channel) => Math.round(Math.min(Math.max(channel, 0), 1) * 255).toString(16).padStart(2, '0')).join('')}`;

function toHsl([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return [0, 0, lightness];
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  const hue = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return [hue * 60, saturation, lightness];
}

function fromHsl([hue, saturation, lightness]) {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const second = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const match = lightness - chroma / 2;
  const sector = Math.floor(((hue % 360) + 360) % 360 / 60);
  const [r, g, b] = [[chroma, second, 0], [second, chroma, 0], [0, chroma, second], [0, second, chroma], [second, 0, chroma], [chroma, 0, second]][sector];
  return [r + match, g + match, b + match];
}

function readPixels(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.decoding = 'async';
    image.addEventListener('error', () => reject(new Error('pochette refusée')));
    image.addEventListener('load', () => {
      const canvas = document.createElement('canvas');
      canvas.width = SAMPLE;
      canvas.height = SAMPLE;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(image, 0, 0, SAMPLE, SAMPLE);
      try {
        resolve(context.getImageData(0, 0, SAMPLE, SAMPLE).data);
      } catch (error) {
        reject(error);
      }
    });
    image.src = url;
  });
}

// Couleurs regroupées par cases de teinte : la dominante a le plus de pixels, la vive pèse ses pixels par sa saturation.
function paletteOf(data) {
  const buckets = new Map();
  for (let offset = 0; offset < data.length; offset += 4) {
    const key = ((data[offset] >> BUCKET_SHIFT) << 10) | ((data[offset + 1] >> BUCKET_SHIFT) << 5) | (data[offset + 2] >> BUCKET_SHIFT);
    const bucket = buckets.get(key) ?? { r: 0, g: 0, b: 0, count: 0 };
    bucket.r += data[offset];
    bucket.g += data[offset + 1];
    bucket.b += data[offset + 2];
    bucket.count += 1;
    buckets.set(key, bucket);
  }
  const colors = [...buckets.values()].map((bucket) => {
    const channels = [bucket.r, bucket.g, bucket.b].map((sum) => sum / bucket.count / 255);
    const max = Math.max(...channels);
    const saturation = max ? (max - Math.min(...channels)) / max : 0;
    return { channels, count: bucket.count, max, saturation };
  });
  const lit = colors.filter((color) => color.max >= MIN_BRIGHTNESS);
  if (lit.length === 0) return GREY_FALLBACK;
  const dominant = lit.reduce((best, color) => (color.count > best.count ? color : best));
  const vivid = lit.reduce((best, color) => (color.count * color.saturation ** 2 > best.count * best.saturation ** 2 ? color : best));
  if (vivid.saturation < 0.12) return { accent: PURE_WHITE, base: toHex(dominant.channels) };
  const [hue, saturation, lightness] = toHsl(vivid.channels);
  const accent = fromHsl([hue, Math.max(saturation, ACCENT_MIN_SATURATION), Math.min(Math.max(lightness, ACCENT_MIN_LIGHTNESS), ACCENT_MAX_LIGHTNESS)]);
  return { accent: toHex(accent), base: toHex(dominant.channels) };
}

function coverUrl(track) {
  const images = (track?.album?.images ?? []).filter((image) => image?.url);
  // La plus petite suffit : 32 pixels de côté sont lus.
  return images.reduce((smallest, image) => ((image.width ?? Infinity) < (smallest?.width ?? Infinity) ? image : smallest), images[0])?.url ?? null;
}

async function follow(state) {
  const url = coverUrl(state.track);
  if (!url || url === shownUrl) return;
  shownUrl = url;
  try {
    if (!cache.has(url)) {
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
      cache.set(url, paletteOf(await readPixels(url)));
    }
    if (shownUrl === url) setCoverColors(cache.get(url));
  } catch (error) {
    cache.delete(url);
    log(`couleurs de la pochette indisponibles (${error.name})`);
  }
}

export function initCoverTheme() {
  player.subscribe((state) => {
    follow(state);
  });
}
