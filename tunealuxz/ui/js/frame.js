// Injecté dans tous les cadres : le lecteur du SDK vit dans un cadre d'une autre origine,
// la page de l'app ne peut donc régler sa vitesse que par messages.
(() => {
  if (window.top === window) return;

  const APP_ORIGIN = '__APP_ORIGIN__';
  const COMMAND = 'spotirust:fx';
  const STATUS = 'spotirust:fx-status';
  const MEDIA_EVENTS = ['ratechange', 'loadedmetadata', 'playing'];
  const NEUTRAL_RATE = 1;
  const RATE_LIMITS = [0.5, 2];
  const RATE_INTERVAL_MS = 120;

  const nativeRate = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
  const elements = new Set();
  const requestedRates = new WeakMap();
  let settings = null;
  let lastStatus = '';
  let rateTimer = null;
  let lastRateChange = 0;

  function parse(data) {
    const rate = Number.isFinite(data.rate) ? Math.min(RATE_LIMITS[1], Math.max(RATE_LIMITS[0], data.rate)) : NEUTRAL_RATE;
    return { rate, preservePitch: data.preservePitch !== false };
  }

  function report() {
    const first = elements.values().next().value;
    if (!first) return;
    const status = { type: STATUS, elements: elements.size, rate: nativeRate.get.call(first) };
    const serialized = JSON.stringify(status);
    if (serialized === lastStatus) return;
    lastStatus = serialized;
    window.top.postMessage(status, APP_ORIGIN);
  }

  function applyRate(element) {
    const target = settings ? settings.rate : requestedRates.get(element) ?? NEUTRAL_RATE;
    if (settings) {
      element.preservesPitch = settings.preservePitch;
      element.webkitPreservesPitch = settings.preservePitch;
    }
    // Un nouveau chargement remet la vitesse à sa valeur par défaut : on aligne les deux.
    if (element.defaultPlaybackRate !== target) element.defaultPlaybackRate = target;
    if (nativeRate.get.call(element) !== target) nativeRate.set.call(element, target);
  }

  // Le lecteur réécrit régulièrement sa vitesse : lui disputer la valeur fait sauter le son.
  // Ses écritures sont donc mémorisées sans être appliquées, et il relit ce qu'il a écrit.
  Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', {
    configurable: true,
    enumerable: nativeRate.enumerable,
    get() {
      return requestedRates.get(this) ?? nativeRate.get.call(this);
    },
    set(value) {
      requestedRates.set(this, value);
      applyRate(this);
    },
  });

  function applyRates() {
    rateTimer = null;
    lastRateChange = performance.now();
    for (const element of elements) applyRate(element);
    report();
  }

  // Chaque changement de vitesse coûte une micro-coupure à WebKit : pendant qu'on tourne le potard,
  // on en applique quelques-uns par seconde au lieu d'un par mouvement, et toujours le dernier.
  function scheduleRates() {
    if (rateTimer) return;
    const wait = lastRateChange + RATE_INTERVAL_MS - performance.now();
    if (wait <= 0) applyRates();
    else rateTimer = setTimeout(applyRates, wait);
  }

  function adopt(element) {
    if (elements.has(element)) return;
    elements.add(element);
    for (const name of MEDIA_EVENTS) {
      element.addEventListener(name, () => {
        applyRate(element);
        report();
      });
    }
    if (settings) scheduleRates();
    else window.top.postMessage({ type: STATUS, configured: false }, APP_ORIGIN);
  }

  // Tout élément média finit par appeler play() : c'est le point de passage le plus sûr pour le repérer.
  const nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function play(...parameters) {
    adopt(this);
    return nativePlay.apply(this, parameters);
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.data?.type !== COMMAND) return;
    if (window.parent === window.top && event.origin !== APP_ORIGIN) return;
    for (let index = 0; index < window.frames.length; index += 1) window.frames[index].postMessage(event.data, '*');
    settings = parse(event.data);
    for (const element of document.querySelectorAll('audio, video')) adopt(element);
    scheduleRates();
  });
})();
