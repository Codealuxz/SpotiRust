# Plugins SpotiRust

Un plugin ajoute à SpotiRust ce qui lui manque : un **effet audio** écrit en Rust, des **boutons et des pages** écrits en JavaScript, ou les deux à la fois. Il se recharge à chaud : tu enregistres ton fichier et tu l'entends ou le vois une seconde plus tard, sans redémarrer l'app.

| Tu veux… | Tu écris… | Guide |
|---|---|---|
| Transformer le son (filtre, écho, saturation, trémolo, ton propre égaliseur…) | Un effet en Rust, compilé en WebAssembly | [effets.md](effets.md) |
| Ajouter un onglet dans le menu, un bouton, une page de réglages, réagir aux titres, appeler l'API Spotify | Un script JavaScript | [interface.md](interface.md) |
| Connaître le format exact (plugin.json, interface binaire, limites, sécurité) | — | [reference.md](reference.md) |

## En cinq minutes

Il te faut [Rust](https://rustup.rs) (la cible WebAssembly est ajoutée toute seule au premier build).

```bash
cd ~/Documents
"<dépôt>/plugins/plugin.sh" new mon-effet --ui
cd mon-effet
"<dépôt>/plugins/plugin.sh" watch
```

1. `new` crée le dossier `mon-effet` avec un effet (`src/lib.rs`), un script (`plugin.js`) et la fiche du plugin (`plugin.json`).
2. `watch` compile et installe le plugin, puis recommence à chaque fois que tu enregistres un fichier.
3. Dans SpotiRust, ouvre **Paramètres › Plugins › Installés** et active **Mon effet**. Sa carte apparaît aussi sur la page **Son › Effets**, à côté des effets intégrés, avec ses curseurs générés tout seuls.
4. Modifie `process` dans `src/lib.rs`, enregistre : tu entends le changement.

> Les effets passent par le moteur audio de SpotiRust : active **Son › Lecture › Traitement audio** (macOS 14.2 et plus, Windows).

## Ce que contient un plugin

```
mon-effet/
├── plugin.json      la fiche : identifiant, nom, fichiers
├── Cargo.toml       seulement s'il y a un effet
├── src/lib.rs       l'effet en Rust
├── plugin.js        le script d'interface (facultatif)
└── style.css        une feuille de style (facultative)
```

Une fois installé, le plugin vit dans le dossier des plugins de SpotiRust :

| Système | Dossier |
|---|---|
| macOS | `~/Library/Application Support/SpotiRust/plugins` |
| Windows | `%APPDATA%\SpotiRust\plugins` |
| Linux | `~/.config/SpotiRust/plugins` |

Le bouton **Ouvrir le dossier** de la page Plugins y mène directement. Un plugin n'est qu'un dossier : pour en partager un, envoie son dossier installé (avec `effect.wasm` déjà compilé), la personne le dépose dans le sien. Pas besoin de Rust pour l'utiliser, seulement pour le modifier.

## L'outil `plugin.sh`

| Commande | Effet |
|---|---|
| `plugin.sh new <id> [--ui] [--sans-effet] [--pc \| --mobile]` | Crée un plugin. `--ui` ajoute un script, `--sans-effet` ne garde que le script. Demande où il marche ; `--pc` ou `--mobile` répond d'avance. |
| `plugin.sh build [dossier]` | Compile l'effet et installe le plugin. |
| `plugin.sh watch [dossier]` | Pareil, à chaque modification. Une erreur de compilation n'arrête pas la surveillance. |
| `plugin.sh install [dossier]` | Installe sans compiler (plugin sans effet). |
| `plugin.sh list` / `remove <id>` / `where` | Plugins installés, désinstaller, chemin du dossier. |

Sous Windows, lance-le depuis Git Bash.

## La Boutique

**Paramètres › Plugins › Boutique** liste les plugins du dépôt communautaire [SpotiRust-Plugins](https://github.com/Codealuxz/SpotiRust-Plugins) : un clic installe et active, et les mises à jour s'y proposent.

Pour y publier le tien, ouvre une pull request qui ajoute son dossier dans `plugins/`. La CI vérifie la fiche, compile l'effet depuis tes sources (aucun binaire n'est accepté) et, une fois la pull request fusionnée, publie le catalogue. SpotiRust vérifie l'empreinte SHA-256 de chaque fichier téléchargé. Le [guide pas à pas](https://github.com/Codealuxz/SpotiRust-Plugins/blob/main/docs/creer-un-plugin.md) va de la création à la publication.

## Les exemples

Dans [`plugins/exemples`](../../plugins/exemples), à lire dans cet ordre :

| Exemple | Ce qu'il montre |
|---|---|
| `tremolo` | Le minimum : un oscillateur, trois curseurs et un choix de forme d'onde. |
| `bitcrusher` | Un réglage par crans (`step`) et un mélange son d'origine / son traité. |
| `lofi` | Effet + script : filtres, ligne de retard, bruit, et un bouton dans la barre de lecture qui pilote l'effet. |
| `session` | Script seul : suit la lecture, garde des données, ajoute un onglet dans le menu et une page aux Paramètres. |

Pour les compiler et les installer tous : `cd plugins && for e in exemples/*; do ./plugin.sh build "$e"; done`.

## Sécurité, en bref

- **Un effet est enfermé.** Il tourne dans un interpréteur WebAssembly qui ne lui donne que le bloc de son à traiter : ni fichiers, ni réseau, ni mémoire de l'app. S'il plante ou boucle sans fin, le moteur le retire en quelques millisecondes et la musique continue. Il est coupé et l'erreur s'affiche sur sa carte.
- **Un script ne l'est pas.** Il tourne dans l'interface avec les mêmes droits que SpotiRust, y compris l'accès à ton compte Spotify. N'installe un script que si tu fais confiance à son auteur, ou après l'avoir lu.

Détails dans [reference.md](reference.md#sécurité).
