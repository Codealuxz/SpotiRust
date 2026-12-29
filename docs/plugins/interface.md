# Écrire un script d'interface

Un script ajoute des choses à l'interface de SpotiRust et réagit à la lecture. C'est un module JavaScript (ES) déclaré dans `plugin.json` :

```json
{ "id": "mon-plugin", "name": "Mon plugin", "script": "plugin.js", "style": "style.css" }
```

```js
export function activate(spotirust) {
  spotirust.ui.addButton({
    label: 'Dire le titre',
    icon: 'sparkle',
    onClick: () => spotirust.ui.toast(spotirust.player.state().track?.name ?? 'Rien en cours'),
  });
}
```

`activate` est appelée quand le plugin est activé, et à nouveau à chaque modification d'un de ses fichiers. **Tout ce que tu ajoutes par l'API est retiré tout seul** quand le plugin est coupé ou rechargé : boutons, onglets, pages, styles, abonnements. Si tu crées autre chose toi-même (un minuteur, un écouteur sur `document`), nettoie-le avec `spotirust.onDispose(...)` ou en renvoyant une fonction depuis `activate`.

`activate` peut être `async`. Le module peut aussi l'exporter par défaut (`export default function (spotirust) {…}`). Un script peut en importer d'autres de son dossier avec un chemin relatif (`import { x } from './outils.js'`).

## L'objet `spotirust`

### Identité et utilitaires

| Membre | Description |
|---|---|
| `id` | Identifiant du plugin. |
| `manifest` | `{ name, version, author, description }`. |
| `log(...valeurs)` | Écrit dans la console et dans le journal de l'app, préfixé `[plugin id]`. |
| `onDispose(fonction)` | Appelée à la coupure ou au rechargement. |
| `storage.get(clé, défaut)` / `set(clé, valeur)` / `remove(clé)` | Petit stockage JSON propre au plugin, gardé entre les lancements. |

### `player` : la lecture

| Membre | Description |
|---|---|
| `state()` | État complet : `track` (objet titre Spotify), `paused`, `position`, `duration`, `context`, `ready`… |
| `position()` | Position actuelle en millisecondes, extrapolée entre deux mises à jour. |
| `onChange(f)` | `f(state)` à chaque changement (titre, pause, position sautée…). Renvoie une fonction de désabonnement. |
| `onTrack(f)` | `f(track, state)` seulement quand le titre change. |
| `onTick(f)` | Deux fois par seconde pendant la lecture, fenêtre visible. |
| `play({ uris, contextUri, offsetUri, positionMs })` | Lance une lecture. |
| `toggle()`, `next()`, `previous()` | Commandes de base. |
| `seek(ms)` | Aller à une position. |
| `setVolume(v)` | Volume de 0 à 1. |
| `registerFallback(lecteur)` | Lecture de secours quand Spotify refuse de lancer un titre (blocage, erreur serveur, lecteur injoignable). `lecteur` fournit `play(uris, index, positionMs)` (promesse : vrai si la lecture part), et au choix `available()`, `stop()`, `toggle()`, `next()`, `previous()`, `seek(ms)`, `setVolume(gain)`, `onState(fn)` ; il appelle `fn({ track, paused, position, duration })` pour que la barre de lecture suive. Un seul à la fois. Le plugin **Crossfade en secours** en est l'exemple complet. |

### `spotify` : l'API Web de Spotify

Écris les chemins comme dans la documentation de Spotify (`/me/tracks`) : SpotiRust ajoute `/v1` tout seul.

`onResponse(fn)` appelle `fn(chemin, corps)` après chaque lecture réussie faite par l'app ou un plugin : de quoi suivre les titres vus passer sans rien redemander à Spotify.

Requêtes authentifiées avec le compte connecté, mises en cache et limitées comme celles de l'app.

```js
const top = await spotirust.spotify.get('/me/top/artists', { limit: 10 });
await spotirust.spotify.put('/me/tracks', { body: { ids: [trackId] } });
```

| Membre | Description |
|---|---|
| `get(chemin, query)` | `GET`. `query` devient les paramètres de l'adresse. |
| `put(chemin, { query, body })`, `post(...)`, `del(...)` | Écritures. |

Les chemins sont ceux de la [documentation Spotify](https://developer.spotify.com/documentation/web-api), sans `https://api.spotify.com/v1`.

### `effect` : piloter son propre effet audio

Pour un plugin qui a aussi un `effect.wasm`. Les identifiants sont ceux déclarés dans `params()` côté Rust.

| Membre | Description |
|---|---|
| `params()` | Liste des réglages (`id`, `name`, `kind`, `min`, `max`, `default`…). |
| `get(id)` | Valeur actuelle. |
| `set(id, valeur)` | Change la valeur : entendue au bloc suivant, enregistrée, et le curseur de l'app suit. |
| `reset()` | Valeurs par défaut. |
| `clear()` | Vide les mémoires de l'effet (échos, analyse en cours) sans toucher aux réglages. Utile à chaque changement de titre. |
| `outputs()` | Promesse des sorties publiées par l'effet : `{ values: [..], byId: { id: valeur } }`. |
| `watch(fn, { fps })` | Appelle `fn(byId, values)` jusqu'à `fps` fois par seconde (30 par défaut, 60 au plus), pas quand la fenêtre est cachée. Renvoie une fonction pour arrêter. |

Les **sorties** vont dans l'autre sens : l'effet mesure le son (spectre, tempo, niveau) et le script affiche le résultat. Voir [effets.md](effets.md#publier-des-valeurs-pour-linterface).

```js
// Un témoin qui grossit avec le niveau mesuré par l'effet.
const dot = spotirust.ui.el('i', { class: 'mon-temoin' });
spotirust.ui.inject('player-side', dot);
spotirust.effect.watch(({ level }) => {
  dot.style.transform = `scale(${0.6 + level})`;
});
```

```js
// Fait respirer un filtre au rythme de la position du morceau.
spotirust.player.onTick(() => {
  const phase = (spotirust.player.position() / 4000) % 1;
  spotirust.effect.set('cutoff', 400 + 3000 * (0.5 - 0.5 * Math.cos(phase * Math.PI * 2)));
});
```

### `trackpad` : le moteur du trackpad (Mac)

| Membre | Description |
|---|---|
| `available()` | Promesse : vrai si un trackpad Force Touch est là. |
| `play({ tones, ms, level })` | Joue ensemble jusqu'à 4 notes `[hz, force]` (40 à 4 000 Hz) pendant `ms` (1 000 au plus), à la force `level` (0 à 1). |
| `follow(on)` | Joue en continu ce que publie l'effet du plugin : ses sorties doivent s'appeler `hz1`, `amp1`, `hz2`, `amp2`, `level` et `tick` (un compteur qui avance à chaque mesure : figé, le trackpad se tait). Coupé tout seul avec le plugin. La musique tactile laisse la place pendant ce temps. |

La somme des forces est ramenée à 1 : le moteur n'est jamais poussé au-delà de sa force normale. Une ancienne version de SpotiRust n'a pas cet objet : teste `spotirust.trackpad`.

### `ui` : l'interface

| Membre | Description |
|---|---|
| `addTab({ title, icon, svg, render })` | Ajoute un **onglet dans le menu de gauche**, sous Accueil / Playlists / Albums. `render(vue)` remplit la page à chaque ouverture et peut renvoyer une fonction appelée quand on la quitte. |
| `addButton({ label, icon, svg, onClick })` | Bouton dans la barre de lecture, à côté des effets. |
| `addSettingsPage({ title, intro, render, replacesControls })` | Réglages affichés sous la carte du plugin, dans **Paramètres › Plugins**, quand il est activé. `render(conteneur)` est rappelée à chaque fois que la carte est redessinée : relis tes valeurs dans `storage`. Avec `replacesControls: true`, les curseurs automatiques de l'effet disparaissent au profit de ta page. |
| `style(css)` | Ajoute une feuille de style. Le champ `style` de `plugin.json` fait la même chose avec un fichier. |
| `toast(texte)` | Petite notification en bas de l'écran. |
| `dialog({ title, message, fields, confirmLabel, danger })` | Fenêtre de confirmation ou petit formulaire de l'app. Promesse : les valeurs des champs (ou `true`), `null` si annulé. |
| `copy(texte)` | Copie dans le presse-papiers. |
| `navigate(route)` | Ouvre une page : `{ name: 'home' }`, `{ name: 'playlist', id }`, `{ name: 'album', id }`, `{ name: 'artist', id }`, `{ name: 'settings', tab: 'sound' }`. |
| `el(tag, options, enfants)` | Crée un élément : `options` = `{ class, text, attrs, on: { click } }`. Le texte passe par `textContent`, jamais en HTML. |
| `icon(nom, taille)` | Une icône de SpotiRust en SVG. Noms courants : `play`, `pause`, `sparkle`, `chart`, `disc`, `list`, `mixer`, `sliders`, `speaker`, `folder`, `plus`, `reset`, `repeat`, `refresh`, `lyrics`, `user`. |

Chaque `add…` renvoie une fonction qui retire ce qui a été ajouté.

Les icônes personnalisées (`svg`) sont du SVG en texte, `viewBox="0 0 24 24"` conseillé. Elles prennent la couleur du texte (`fill: currentColor`). Les scripts et attributs `on…` qu'elles contiendraient sont retirés.

```js
spotirust.ui.addTab({
  title: 'Mes stats',
  icon: 'chart',
  async render(view) {
    view.append(spotirust.ui.el('h1', { text: 'Tes artistes du moment' }));
    const { items } = await spotirust.spotify.get('/me/top/artists', { limit: 10 });
    for (const artist of items) view.append(spotirust.ui.el('p', { text: artist.name }));
  },
});
```

## Modifier n'importe quelle partie de l'interface

Un script a accès à toute la page : il peut déplacer, cacher, remplacer ou restyler n'importe quel élément. Mais les classes internes de SpotiRust (`.player`, `.now-cover`…) peuvent changer d'une version à l'autre. Pour un plugin qui ne casse pas, accroche-toi aux **points d'ancrage**, des attributs `data-slot` qui restent stables :

| Point d'ancrage | Zone |
|---|---|
| `shell` | Toute la fenêtre sous la barre de titre |
| `titlebar` | La barre de titre |
| `sidebar` | La barre latérale |
| `nav` | Le menu de la barre latérale |
| `main` | La page affichée |
| `player` | La barre de lecture |
| `player-now` | Pochette et titre en cours |
| `player-controls` | Boutons de lecture |
| `player-side` | Boutons de droite de la barre de lecture |
| `side-panel` | Le panneau latéral (En cours, file d'attente, paroles) |

```js
// Un bloc ajouté dans la barre latérale, remis en place si l'interface est redessinée, retiré à la coupure du plugin.
spotirust.ui.inject('sidebar', spotirust.ui.el('p', { text: 'Bonne écoute' }), { position: 'prepend' });

// En CSS : cibler l'ancrage plutôt que la classe interne.
spotirust.ui.style('[data-slot="player"] { border-radius: 0; }');

// Réagir à chaque page affichée (accueil, playlist, album…).
spotirust.ui.onPage((route, view) => {
  if (route.name === 'playlist') view.prepend(spotirust.ui.el('p', { text: `Playlist ${route.id}` }));
});
```

| Fonction | Rôle |
|---|---|
| `ui.slots` | La liste des noms d'ancrage. |
| `ui.slot(nom)` | L'élément de cet ancrage, ou `null`. |
| `ui.inject(nom, élément, { position })` | Place l'élément : `append` (défaut), `prepend`, `before` ou `after`. Renvoie une fonction qui le retire. |
| `ui.onPage(fn)` | `fn(route, view)` à chaque page affichée. Renvoie une fonction pour arrêter. |

Tout ce que tu ajoutes avec `inject`, `style`, `addButton`, `addTab` ou `addSettingsPage` est retiré tout seul quand le plugin est coupé ou rechargé. Ce que tu modifies directement dans la page, à toi de le remettre dans `onDispose`.

## Le style

Le champ `style` de `plugin.json` charge une feuille CSS. Pour ne toucher qu'à tes éléments, cible l'attribut `data-plugin` que SpotiRust pose sur tout ce que tu ajoutes :

```css
.plugin-button[data-plugin="mon-plugin"].is-on { color: var(--accent); }
.plugin-view[data-plugin="mon-plugin"] h1 { font-size: 28px; }
```

Variables utiles : `--accent`, `--text`, `--muted`, `--faint`, `--bg`, `--panel`, `--raised`, `--line`, `--danger`, `--ease`, `--spring`. Classes réutilisables pour avoir l'air natif : `settings-section`, `section-title`, `settings-hint`, `settings-stack`, `fx-ghost` (bouton secondaire), `plugin-tag`.

## Mettre au point

- Les messages de `spotirust.log` vont dans le journal de l'app. En lançant SpotiRust depuis un terminal (`open -n --stdout /tmp/sr.log --stderr /tmp/sr.log /Applications/SpotiRust.app`), tu les vois en direct.
- Une erreur dans `activate` coupe le script et s'affiche en rouge sur sa carte. Le plugin réessaie dès que le fichier change.
- Le rechargement est automatique : enregistre, c'est appliqué en une seconde environ.
- Les réglages ajoutés par `addSettingsPage` apparaissent aussitôt sous la carte du plugin.

## Ce qu'un script peut faire, et ce qu'il ne doit pas faire

Un script tourne dans la page de SpotiRust avec les mêmes droits qu'elle : il peut lire le DOM, appeler l'API Spotify avec ton compte, modifier ta bibliothèque. C'est ce qui le rend puissant, et c'est pourquoi **il ne faut installer que des scripts de confiance**. Les effets audio, eux, sont isolés (voir [reference.md](reference.md#sécurité)).

La politique de sécurité de la page interdit de charger du code depuis Internet : un script ne peut importer que des fichiers de son propre dossier. Les requêtes réseau sont limitées aux services de Spotify.
