import { el } from './dom.js';

// Graphiques des statistiques, dessinés en canvas pour animer chaque barre et chaque pic avec un rebond.
const BAR_RADIUS = 6;
const BAR_MIN = 4;
const BAR_TOP_ROOM = 18;
const IDLE_ALPHA = 0.9;
const RADAR_FILL_ALPHA = 0.22;
const MAX_PIXEL_RATIO = 2;
const BAR_GAP = 0.28;
const BAR_GROW_MS = 720;
const BAR_STAGGER_MS = 22;
const HOVER_MS = 260;
const HOVER_LIFT = 0.07;
const RADAR_MS = 900;
const RADAR_STAGGER_MS = 60;
const RADAR_RINGS = 3;
const RADAR_LABEL_GAP = 16;
const RADAR_DOT = 4.5;
const BACK_OVERSHOOT = 2.2;

const clamp = (value) => Math.min(1, Math.max(0, value));
// Dépasse la cible puis revient : c'est ce qui donne le rebond des barres et des pics.
const bounce = (progress) => 1 + (BACK_OVERSHOOT + 1) * (progress - 1) ** 3 + BACK_OVERSHOOT * (progress - 1) ** 2;
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function palette(node) {
  const style = getComputedStyle(node);
  const read = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
  return { accent: read('--accent', '#c6f04d'), text: read('--text', '#f2f2f0'), faint: read('--faint', '#5d656d'), line: read('--line', '#2c3137') };
}

// Canvas calé sur la taille de son hôte ; « draw » reçoit le contexte en pixels CSS.
function surface(host, draw) {
  const canvas = el('canvas', { class: 'chart-canvas', attrs: { 'aria-hidden': 'true' } });
  const context = canvas.getContext('2d');
  let width = 0;
  let height = 0;
  let frame = null;

  function paint() {
    frame = null;
    if (width === 0 || height === 0) return;
    context.clearRect(0, 0, width, height);
    if (draw(context, width, height, performance.now())) request();
  }
  function request() {
    frame ??= requestAnimationFrame(paint);
  }
  const sized = new ResizeObserver(() => {
    const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
    width = host.clientWidth;
    height = host.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    request();
  });
  host.append(canvas);
  sized.observe(host);
  return {
    canvas,
    request,
    size: () => ({ width, height }),
    stop() {
      sized.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}

/** Barres : `items` = [{ value, title, label, strong }]. Renvoie { node, stop }. */
export function chartBars(items) {
  const top = Math.max(...items.map((item) => item.value), 1);
  const plot = el('div', { class: 'chart-plot' });
  const tip = el('div', { class: 'chart-tip', attrs: { role: 'status' } });
  const labels = el('div', { class: 'chart-labels' }, items.map((item) => el('span', { class: item.strong ? 'is-strong' : '', text: item.label ?? '' })));
  labels.style.setProperty('--count', String(items.length));
  const node = el('div', { class: 'chart-bars' }, [plot, tip, labels]);
  const colors = palette(document.documentElement);
  const born = performance.now();
  const still = reducedMotion();
  const lifts = items.map(() => ({ from: 0, to: 0, at: 0 }));
  let hovered = -1;

  const liftOf = (index, now) => {
    const lift = lifts[index];
    const progress = still ? 1 : clamp((now - lift.at) / HOVER_MS);
    return lift.from + (lift.to - lift.from) * (lift.to > lift.from ? bounce(progress) : progress);
  };

  const chart = surface(plot, (context, width, height, now) => {
    const slot = width / items.length;
    const barWidth = Math.max(3, slot * (1 - BAR_GAP));
    let moving = false;
    items.forEach((item, index) => {
      const grown = still ? 1 : clamp((now - born - index * BAR_STAGGER_MS) / BAR_GROW_MS);
      const lift = liftOf(index, now);
      if (grown < 1 || (!still && now - lifts[index].at < HOVER_MS)) moving = true;
      const full = Math.max(BAR_MIN, (item.value / top) * (height - BAR_TOP_ROOM));
      const barHeight = Math.max(0, full * (grown === 0 ? 0 : bounce(grown)) * (1 + lift * HOVER_LIFT));
      const wide = barWidth * (1 + lift * HOVER_LIFT * 2);
      const active = index === hovered || item.strong;
      context.globalAlpha = active ? 1 : item.value > 0 ? IDLE_ALPHA : 1;
      context.fillStyle = active ? colors.accent : item.value > 0 ? colors.text : colors.line;
      context.beginPath();
      context.roundRect(index * slot + (slot - wide) / 2, height - barHeight, wide, barHeight, Math.min(BAR_RADIUS, wide / 2, barHeight / 2));
      context.fill();
    });
    context.globalAlpha = 1;
    return moving;
  });

  function hover(index) {
    if (index === hovered) return;
    const now = performance.now();
    for (const target of [hovered, index]) {
      if (target < 0) continue;
      lifts[target] = { from: liftOf(target, now), to: target === index ? 1 : 0, at: now };
    }
    hovered = index;
    tip.classList.toggle('is-shown', index >= 0);
    if (index >= 0) {
      tip.textContent = items[index].title;
      tip.style.setProperty('--at', `${((index + 0.5) / items.length) * 100}%`);
    }
    chart.request();
  }
  plot.addEventListener('pointermove', (event) => {
    const box = plot.getBoundingClientRect();
    hover(Math.min(items.length - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * items.length))));
  });
  plot.addEventListener('pointerleave', () => hover(-1));
  return { node, stop: chart.stop };
}

/** Radar : `set([{ label, value }])` avec des valeurs de 0 à 1 ; les pics glissent vers leurs nouvelles valeurs. */
export function chartRadar() {
  const plot = el('div', { class: 'chart-radar' });
  const colors = palette(document.documentElement);
  const still = reducedMotion();
  let axes = [];
  let from = [];
  let changedAt = 0;

  const chart = surface(plot, (context, width, height, now) => {
    const count = axes.length;
    if (count < 3) return false;
    const font = `600 12px ${getComputedStyle(document.body).fontFamily}`;
    context.font = font;
    const widest = Math.max(...axes.map((axis) => context.measureText(axis.label).width));
    const radius = Math.max(40, Math.min(width / 2 - widest - RADAR_LABEL_GAP, height / 2 - RADAR_LABEL_GAP - 14));
    const centerX = width / 2;
    const centerY = height / 2;
    const angle = (index) => -Math.PI / 2 + (index / count) * Math.PI * 2;
    const point = (index, share) => [centerX + Math.cos(angle(index)) * radius * share, centerY + Math.sin(angle(index)) * radius * share];
    let moving = false;
    const values = axes.map((axis, index) => {
      const progress = still ? 1 : clamp((now - changedAt - index * RADAR_STAGGER_MS) / RADAR_MS);
      if (progress < 1) moving = true;
      const start = from[index] ?? 0;
      return Math.max(0.04, start + (axis.value - start) * (progress === 0 ? 0 : bounce(progress)));
    });

    context.strokeStyle = colors.line;
    context.lineWidth = 1;
    for (let ring = 1; ring <= RADAR_RINGS; ring += 1) {
      context.beginPath();
      axes.forEach((axis, index) => context[index === 0 ? 'moveTo' : 'lineTo'](...point(index, ring / RADAR_RINGS)));
      context.closePath();
      context.stroke();
    }
    axes.forEach((axis, index) => {
      context.beginPath();
      context.moveTo(centerX, centerY);
      context.lineTo(...point(index, 1));
      context.stroke();
    });

    const shape = new Path2D();
    values.forEach((value, index) => shape[index === 0 ? 'moveTo' : 'lineTo'](...point(index, value)));
    shape.closePath();
    context.fillStyle = colors.accent;
    context.globalAlpha = RADAR_FILL_ALPHA;
    context.fill(shape);
    context.globalAlpha = 1;
    context.strokeStyle = colors.accent;
    context.lineWidth = 2.5;
    context.lineJoin = 'round';
    context.stroke(shape);
    values.forEach((value, index) => {
      context.beginPath();
      context.arc(...point(index, value), RADAR_DOT, 0, Math.PI * 2);
      context.fill();
    });

    context.fillStyle = colors.text;
    context.textBaseline = 'middle';
    axes.forEach((axis, index) => {
      const [x, y] = point(index, 1);
      const side = Math.cos(angle(index));
      context.textAlign = Math.abs(side) < 0.2 ? 'center' : side > 0 ? 'left' : 'right';
      context.fillText(axis.label, x + Math.sign(Math.abs(side) < 0.2 ? 0 : side) * 10, y + Math.sin(angle(index)) * 14);
    });
    return moving;
  });

  return {
    node: plot,
    stop: chart.stop,
    set(next) {
      const previous = new Map(axes.map((axis) => [axis.label, axis.value]));
      from = next.map((axis) => previous.get(axis.label) ?? 0);
      axes = next;
      changedAt = performance.now();
      chart.request();
    },
  };
}
