// Le système est annoncé par la coque avant le chargement de la page ; sans annonce, c'est macOS.
const PLATFORM = typeof window.__platform === 'string' ? window.__platform : 'macos';
export const IS_MAC = PLATFORM === 'macos';
export const IS_WINDOWS = PLATFORM === 'windows';
export const THIS_DEVICE = IS_MAC ? 'ce Mac' : 'ce PC';

document.documentElement.dataset.platform = PLATFORM;
