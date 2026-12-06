import { el } from './dom.js';
import { openDialog } from './menu.js';
import { readThumbStyle, readThumbImage, writeThumbImage } from './library.js';
import { log } from './bridge.js';
import { styledCover } from './thumbs.js';
import { THUMB_STYLES, THUMB_TINTS, THUMB_TINT_LABELS, THUMB_SIZES, THUMB_BASES, THUMB_SEED_MAX } from './thumb-fx.js';
import { icon } from './icons.js';

const PREVIEW_SIZE = 196;
const STYLE_THUMB = 38;
const DEFAULT_PREF = { style: 'original', size: 3, tint: 0, base: 'cover', seed: 0 };
const BASE_LABELS = { cover: 'Pochette', noise: 'Aléatoire', image: 'Image' };
const IMAGE_SIZE = 640;
const IMAGE_QUALITY = 0.86;
const IMAGE_MAX_BYTES = 25 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/avif'];

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(reader.result));
    reader.addEventListener('error', () => reject(new Error('fichier illisible')));
    reader.readAsDataURL(file);
  });
}

// Recadre au centre en carré et réduit en JPEG : prêt pour les vignettes comme pour Spotify (256 Ko au plus).
async function squareImage(file) {
  if (!IMAGE_TYPES.includes(file.type) || file.size > IMAGE_MAX_BYTES) throw new Error('Image non prise en charge (JPEG, PNG, WebP, GIF, HEIC ou AVIF, 25 Mo au plus).');
  const image = new Image();
  image.src = await readFile(file);
  await image.decode();
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  if (!side) throw new Error('Image vide.');
  const canvas = document.createElement('canvas');
  canvas.width = IMAGE_SIZE;
  canvas.height = IMAGE_SIZE;
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, IMAGE_SIZE, IMAGE_SIZE);
  return canvas.toDataURL('image/jpeg', IMAGE_QUALITY);
}
const REROLL_LABEL = 'Tirer un autre fond';
const UPLOAD_LABEL = 'Remplacer aussi sur Spotify';
const UPLOAD_HINT = 'Définitif : la pochette actuelle de la playlist y est perdue.';
const LOCAL_HINT = 'Visible dans SpotiRust seulement : cette playlist n’est pas à toi.';
const randomSeed = () => Math.floor(Math.random() * (THUMB_SEED_MAX + 1));
const STYLE_LABELS = { original: 'Originale', dither: 'Trame', pixel: 'Pixel', dots: 'Points', lines: 'Lignes', aura: 'Aura' };
// La mosaïque et l'aura gardent les couleurs de l'image : la teinte ne les concerne pas.
const TINTED_STYLES = ['dither', 'dots', 'lines'];

const pressable = (className, children, onClick, attrs = {}) => el('button', { class: className, attrs: { type: 'button', 'aria-pressed': 'false', ...attrs }, on: { click: onClick } }, children);
const group = (label, children, className = '') => el('div', { class: `thumb-group ${className}`.trim(), attrs: { role: 'group', 'aria-label': label } }, [el('span', { class: 'dialog-label', text: label }), ...children]);

// Ouvre le choix de miniature d'une playlist. Résout avec { pref, upload }, ou null si le dialogue est annulé.
// « upload » demande d'en faire aussi la pochette sur Spotify ; proposé seulement pour une playlist à soi.
export async function pickThumbStyle(playlist, { canUpload = false } = {}) {
  const pref = { ...(readThumbStyle(playlist.id) ?? DEFAULT_PREF) };
  // Sur une playlist à soi, appliquer envoie aussi la miniature sur Spotify, sauf si on décoche.
  let upload = canUpload;
  const preview = el('div', { class: 'thumb-preview' });
  const stored = readThumbImage(playlist.id);
  if (stored) pref.image = stored;
  const picker = el('input', { class: 'thumb-file', attrs: { type: 'file', accept: IMAGE_TYPES.join(','), hidden: true } });
  const imageError = el('p', { class: 'thumb-error', attrs: { role: 'alert' } });
  picker.addEventListener('change', async () => {
    const [file] = picker.files ?? [];
    picker.value = '';
    if (!file) return;
    imageError.textContent = '';
    try {
      change({ base: 'image', image: await squareImage(file) });
    } catch (error) {
      log(`miniature : image refusée (${error.message})`);
      imageError.textContent = error.message;
    }
  });
  const reroll = el('button', { class: 'thumb-reroll', attrs: { type: 'button', title: REROLL_LABEL, 'aria-label': REROLL_LABEL }, on: { click: () => change({ seed: randomSeed() }) } }, [icon('dice', 18)]);
  // « Image » ouvre le choix d'un fichier à chaque clic : c'est aussi la façon d'en changer.
  const pickBase = (base) => {
    if (base === 'image') {
      if (pref.image && pref.base !== 'image') change({ base });
      else picker.click();
      return;
    }
    change(base === 'noise' && pref.base !== 'noise' ? { base, seed: randomSeed() } : { base });
  };
  const bases = THUMB_BASES.map((base) => pressable('thumb-segment', [document.createTextNode(BASE_LABELS[base])], () => pickBase(base)));
  const styles = THUMB_STYLES.map((style) => {
    const art = el('span', { class: 'thumb-style-art' });
    return { style, art, node: pressable('thumb-style', [art, el('span', { text: STYLE_LABELS[style] })], () => change({ style })) };
  });
  const size = el('input', { attrs: { type: 'range', min: '1', max: String(THUMB_SIZES), step: '1', 'aria-label': 'Taille du motif' } });
  const tints = THUMB_TINTS.map((color, tint) => {
    const button = pressable('thumb-tint', color ? [] : [icon('image', 14)], () => change({ tint }), { title: THUMB_TINT_LABELS[tint], 'aria-label': THUMB_TINT_LABELS[tint] });
    if (color) button.style.setProperty('--tint', color);
    return button;
  });
  const sizeGroup = group('Taille du motif', [size]);
  const tintGroup = group('Teinte', [el('div', { class: 'thumb-tints' }, tints)]);
  const sender = el('button', { class: 'thumb-send', attrs: { type: 'button', role: 'switch', 'aria-checked': 'false' }, on: { click: () => {
    upload = !upload;
    show();
  } } }, [
    el('span', { class: 'thumb-send-text' }, [el('span', { class: 'thumb-send-title', text: UPLOAD_LABEL }), el('span', { class: 'thumb-send-hint', text: UPLOAD_HINT })]),
    el('span', { class: 'thumb-send-track' }, [el('span', { class: 'thumb-send-knob' })]),
  ]);
  let shownStyles = null;

  function show() {
    preview.replaceChildren(styledCover(playlist, pref, PREVIEW_SIZE), reroll);
    bases.forEach((button, index) => button.setAttribute('aria-pressed', String(THUMB_BASES[index] === pref.base)));
    reroll.hidden = pref.base !== 'noise';
    // Les vignettes de style ne sont redessinées que si autre chose que le style a changé.
    const stylesKey = `${pref.base} ${pref.seed} ${pref.size} ${pref.tint} ${pref.image?.length ?? 0}`;
    for (const entry of styles) {
      entry.node.setAttribute('aria-pressed', String(entry.style === pref.style));
      if (stylesKey !== shownStyles) entry.art.replaceChildren(styledCover(playlist, { ...pref, style: entry.style }, STYLE_THUMB));
    }
    shownStyles = stylesKey;
    const tinted = TINTED_STYLES.includes(pref.style);
    tints.forEach((button, tint) => {
      button.setAttribute('aria-pressed', String(tint === pref.tint));
      button.disabled = !tinted;
    });
    tintGroup.classList.toggle('is-off', !tinted);
    size.disabled = pref.style === 'original';
    sizeGroup.classList.toggle('is-off', size.disabled);
    tints.at(-1).title = pref.base === 'noise' ? 'Couleurs du fond' : THUMB_TINT_LABELS.at(-1);
    const unchanged = pref.style === 'original' && pref.base === 'cover';
    sender.disabled = unchanged;
    sender.setAttribute('aria-checked', String(upload && !unchanged));
  }

  function change(patch) {
    Object.assign(pref, patch);
    show();
  }

  size.value = String(pref.size);
  size.addEventListener('input', () => change({ size: Number(size.value) }));
  show();
  const confirmed = await openDialog({
    title: 'Changer la miniature',
    confirmLabel: 'Appliquer',
    body: el('div', { class: 'thumb-picker' }, [
      el('div', { class: 'thumb-stage' }, [preview, el('div', { class: 'thumb-segments', attrs: { role: 'group', 'aria-label': 'Image de départ' } }, bases), picker, imageError]),
      el('div', { class: 'thumb-options' }, [
        group('Style', [el('div', { class: 'thumb-styles' }, styles.map((entry) => entry.node))]),
        sizeGroup,
        tintGroup,
      ]),
      canUpload ? sender : el('p', { class: 'thumb-local', text: LOCAL_HINT }),
    ]),
  });
  if (!confirmed) return null;
  if (pref.base === 'image' && pref.image && pref.image !== stored) await writeThumbImage(playlist.id, pref.image);
  else if (pref.base !== 'image' && stored) await writeThumbImage(playlist.id, null);
  const { image, ...kept } = pref;
  return { pref: kept, upload: canUpload && upload && !sender.disabled };
}
