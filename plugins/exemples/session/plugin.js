// Plugin d'interface seul : suit la lecture, garde un compte et l'affiche dans une page des réglages.
const minutes = (milliseconds) => Math.round(milliseconds / 60000);

export function activate(spotirust) {
  const { player, storage, ui } = spotirust;
  const session = { tracks: 0, listened: 0, artists: new Map() };
  let lastPosition = player.position();
  let page = null;

  function paint() {
    if (!page) return;
    const top = [...session.artists].sort((a, b) => b[1] - a[1]).slice(0, 5);
    page.replaceChildren(
      ui.el('section', { class: 'settings-section' }, [
        ui.el('h2', { class: 'section-title', text: 'Depuis l’ouverture' }),
        ui.el('p', { class: 'settings-hint', text: `${session.tracks} titres, ${minutes(session.listened)} min d’écoute. Record : ${storage.get('record', 0)} titres.` }),
        ...top.map(([name, count]) => ui.el('p', { class: 'plugin-card-text', text: `${name} · ${count}` })),
      ]),
    );
  }

  player.onTrack((track) => {
    if (!track) return;
    session.tracks += 1;
    for (const artist of track.artists ?? []) session.artists.set(artist.name, (session.artists.get(artist.name) ?? 0) + 1);
    if (session.tracks > storage.get('record', 0)) storage.set('record', session.tracks);
    if (session.tracks % 10 === 0) ui.toast(`${session.tracks} titres cette session`);
    paint();
  });

  player.onTick(() => {
    const position = player.position();
    const step = position - lastPosition;
    if (step > 0 && step < 5000 && !player.state().paused) session.listened += step;
    lastPosition = position;
  });

  // Un onglet dans le menu de gauche : il s'affiche comme les pages de SpotiRust.
  ui.addTab({
    title: 'Session',
    icon: 'chart',
    render(view) {
      const title = ui.el('h1', { class: 'settings-page-title', text: 'Ta session' });
      const body = ui.el('div', { class: 'settings-stack' });
      view.append(ui.el('div', { class: 'plugin-tab' }, [title, body]));
      const repaint = () => {
        body.replaceChildren(ui.el('section', { class: 'settings-section' }, [
          ui.el('h2', { class: 'section-title', text: `${session.tracks} titres · ${minutes(session.listened)} min` }),
          ...[...session.artists].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ui.el('p', { class: 'plugin-card-text', text: `${name} · ${count}` })),
        ]));
      };
      repaint();
      const timer = setInterval(repaint, 5000);
      return () => clearInterval(timer);
    },
  });

  ui.addSettingsPage({
    title: 'Session d’écoute',
    intro: 'Ce que tu as écouté depuis l’ouverture de SpotiRust.',
    render(container) {
      page = container;
      paint();
    },
  });

  spotirust.onDispose(() => {
    page = null;
  });
}
