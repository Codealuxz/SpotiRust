// Un bouton dans la barre de lecture : il fait passer l'effet de 0 à son intensité choisie, et inversement.
const CASSETTE = '<svg viewBox="0 0 24 24"><path d="M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Zm0 2v8h2.6l1.5-3h7.8l1.5 3H20V8Zm4.5 2.5a1.5 1.5 0 1 0 0 .01Zm7 0a1.5 1.5 0 1 0 0 .01Z"/></svg>';

export function activate(spotirust) {
  const { effect, storage, ui } = spotirust;
  let remembered = storage.get('amount', 0.7);

  const paint = (button) => button.classList.toggle('is-lofi', effect.get('amount') > 0);

  const remove = ui.addButton({
    label: 'Lo-fi',
    svg: CASSETTE,
    onClick(event) {
      const on = effect.get('amount') > 0;
      if (on) remembered = effect.get('amount');
      storage.set('amount', remembered);
      effect.set('amount', on ? 0 : remembered);
      paint(event.currentTarget);
      ui.toast(on ? 'Lo-fi coupé' : 'Lo-fi allumé');
    },
  });

  spotirust.log('prêt, intensité mémorisée', remembered);
  return remove;
}
