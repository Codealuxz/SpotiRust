// Injecté dans la vue cachée du lecteur web Spotify : ouvre le menu du titre, suit « radio » et renvoie la playlist obtenue.
(() => {
  if (window.top !== window || location.hostname !== 'open.spotify.com') return;
  const POLL_MS = 200;
  const SESSION_WAIT_MS = 15000;
  const MENU_WAIT_MS = 10000;
  const ENTRY_WAIT_MS = 5000;
  const PAGE_WAIT_MS = 10000;
  const TRACK_PATH = /^\/(?:intl-[a-z]+\/)?track\/[0-9A-Za-z]{22}/;
  const PLAYLIST_PATH = /\/playlist\/([0-9A-Za-z]{22})/;
  const RADIO_WORD = /radio/i;
  const SIGNED_IN = '[data-testid="user-widget-link"]';
  const SIGNED_OUT = '[data-testid="login-button"]';

  const post = (message) => window.ipc.postMessage(JSON.stringify(message));
  const step = (name) => post({ type: 'radio_step', step: name });
  const waitFor = (find, timeout) => new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const found = find();
      if (!found && Date.now() - started < timeout) return;
      clearInterval(timer);
      resolve(found || null);
    }, POLL_MS);
  });

  async function session() {
    const mark = await waitFor(() => document.querySelector(`${SIGNED_IN}, ${SIGNED_OUT}`), SESSION_WAIT_MS);
    return Boolean(mark?.matches(SIGNED_IN));
  }

  async function findRadio() {
    if (!await session()) return { error: 'login' };
    step('session ouverte');
    const more = await waitFor(() => document.querySelector('main [data-testid="more-button"]'), MENU_WAIT_MS);
    if (!more) return { error: 'menu' };
    more.click();
    const entry = await waitFor(() => [...document.querySelectorAll('[role="menuitem"]')].find((item) => RADIO_WORD.test(item.textContent)), ENTRY_WAIT_MS);
    if (!entry) return { error: 'entry' };
    step('entree radio trouvee');
    const link = entry.closest('a') ?? entry.querySelector('a');
    const direct = link?.getAttribute('href')?.match(PLAYLIST_PATH);
    if (direct) return { playlist: direct[1] };
    entry.click();
    const landed = await waitFor(() => location.pathname.match(PLAYLIST_PATH), PAGE_WAIT_MS);
    return landed ? { playlist: landed[1] } : { error: 'page' };
  }

  async function run() {
    if (TRACK_PATH.test(location.pathname)) post({ type: 'radio_result', ...await findRadio() });
    else post({ type: 'radio_session', logged_in: await session() });
  }

  run().catch(() => post({ type: 'radio_result', error: 'script' }));
})();
