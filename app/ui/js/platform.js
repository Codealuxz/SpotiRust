// Le système est annoncé par la coque avant le chargement de la page. Sans annonce : macOS dans la vue web,
// Linux dans Chrome, où la page n'a pas de canal `window.ipc`.
const PLATFORM = typeof window.__platform === 'string' ? window.__platform : window.ipc ? 'macos' : 'linux';
export const IS_MAC = PLATFORM === 'macos';
export const IS_WINDOWS = PLATFORM === 'windows';
export const IS_LINUX = PLATFORM === 'linux';
export const THIS_DEVICE = IS_MAC ? 'ce Mac' : 'ce PC';

document.documentElement.dataset.platform = PLATFORM;
