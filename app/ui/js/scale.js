import { el } from './dom.js';

// Barre réglable (lecture, volume) : on la saisit n'importe où, la poignée suit le pointeur.
export function createScale({ onChange = null, onCommit = null } = {}) {
  const node = el('div', { class: 'scale' }, [el('div', { class: 'scale-active' }), el('div', { class: 'scale-heard' }), el('div', { class: 'scale-rest' }), el('div', { class: 'scale-handle' })]);
  let dragging = false;
  const apply = (ratio) => node.style.setProperty('--progress', ratio);
  const ratioAt = (event) => {
    const box = node.getBoundingClientRect();
    return box.width ? Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) : 0;
  };
  new ResizeObserver(([entry]) => node.style.setProperty('--scale-width', `${entry.contentRect.width}px`)).observe(node);
  node.addEventListener('pointerdown', (event) => {
    dragging = true;
    node.classList.add('is-dragging');
    node.setPointerCapture(event.pointerId);
    apply(ratioAt(event));
    onChange?.(ratioAt(event));
  });
  node.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    apply(ratioAt(event));
    onChange?.(ratioAt(event));
  });
  const finish = (event) => {
    if (!dragging) return;
    dragging = false;
    node.classList.remove('is-dragging');
    onCommit?.(ratioAt(event));
  };
  node.addEventListener('pointerup', finish);
  node.addEventListener('pointercancel', finish);
  return {
    node,
    set: (ratio) => {
      if (!dragging) apply(ratio);
    },
    // Deuxième repère : ce qui sort vraiment des enceintes, quand un effet retarde le son.
    setHeard: (ratio) => {
      node.classList.toggle('has-heard', ratio !== null);
      if (ratio !== null) node.style.setProperty('--heard', ratio);
    },
  };
}
