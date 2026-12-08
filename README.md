<p align="center">
  <img src="docs/banner.svg" alt="SpotiRust" width="100%">
</p>

<p align="center">
  <b>Un client Spotify de bureau qui démarre vite et consomme peu.</b><br>
  Une coque Rust autour du lecteur officiel de Spotify, une interface en HTML/CSS/JS natif, et un moteur d'effets sonores maison.
</p>

<p align="center">
  <code>macOS</code>&nbsp;&nbsp;<code>Windows 10 2004+</code>&nbsp;&nbsp;<code>Rust 2024</code>&nbsp;&nbsp;<code>Spotify Premium requis</code>
</p>

<p align="center">
  Sur iPhone et Apple Watch : <a href="https://github.com/Codealuxz/SpotiRust-iPhone"><b>SpotiRust iPhone</b></a>
</p>

<p align="center">
  <img src="docs/screens/accueil.png" alt="L'accueil de SpotiRust" width="100%"><br>
  <sub>Accueil : raccourcis et écoutes récentes</sub>
</p>

<p align="center">
  <img src="docs/screens/bibliotheque.png" alt="Les titres likés dans SpotiRust" width="100%"><br>
  <sub>Bibliothèque : les titres likés, avec la barre de lecture</sub>
</p>

---

## Ce que ça fait

| | |
|---|---|
| **Lecture** | Lecteur officiel (Web Playback SDK), file d'attente, reprise du dernier titre, vitesse et hauteur réglables |
| **Bibliothèque** | Playlists, titres likés, albums, pages artiste, recherche, découverte |
| **Effets sonores** | Graves, réverbération, écho, 8D, égaliseur, appliqués au son de l'app uniquement |
| **Paroles** | Synchronisées, avec un plein écran (pochette ou fond uni) |
| **Jam** | Écoute à plusieurs en temps réel, par un petit serveur WebSocket |
| **Pastille de titre** | L'annonce du titre en cours en haut à droite de l'écran, même app en arrière-plan |
| **Retour haptique** (macOS) | Le trackpad répond aux boutons et aux curseurs, et vibre avec la musique : grosse caisse, caisse claire, charleston, graves tenus |
| **Hors ligne partiel** | Les playlists déjà ouvertes s'affichent depuis le disque, puis se mettent à jour en glissant |
| **Ressources** | Une page qui montre ce que l'app consomme réellement |
| **iPhone et Apple Watch** | Dans un dépôt à part : [SpotiRust iPhone](https://github.com/Codealuxz/SpotiRust-iPhone), avec la reprise de la session du PC |
| **SB'Music en secours** (facultatif) | Relié dans Réglages > Compte, il prend le relais quand Spotify bloque l'app ou ne joint plus son lecteur : le titre lancé est cherché et lu sur SB'Music |

## Version téléphone

L'app iPhone (et sa version Apple Watch) vit dans son propre dépôt : [**SpotiRust iPhone**](https://github.com/Codealuxz/SpotiRust-iPhone). Elle se builde avec xtool ou Xcode, la marche à suivre est dans son README.

Pas besoin de se reconnecter sur le téléphone : dans SpotiRust sur le PC, **Réglages > Compte > Exporter vers le téléphone** copie la session Spotify. Colle-la dans l'app iPhone, à la connexion. Si SB'Music est relié sur le PC, **Copier vers le téléphone** fait de même pour lui.

## Comment c'est construit

```
┌──────────────────────── SpotiRust ────────────────────────┐
│                                                            │
│   ui/  (HTML · CSS · JS natif)                             │
│     │  messages IPC                                        │
│     ▼                                                      │
│   src/  coque Rust (wry + tao)                             │
│     ├─ auth      connexion OAuth (PKCE), jeton au coffre   │
│     ├─ api       appels Spotify, budget, cache RAM + disque│
│     ├─ audio  ─────────►  ../audio-engine  (moteur)        │
│     ├─ toast     pastille native (AppKit / Win32)          │
│     └─ usage     mémoire et processeur                     │
│                                                            │
└────────────────────────────────────────────────────────────┘
          │                                   │
          ▼                                   ▼
   API Web de Spotify               jam-server (Node, WebSocket)
```

Pas d'Electron, pas de framework front, pas de bundler : la vue web est celle du système (WebKit sur macOS, WebView2 sur Windows).

### Les trois dossiers

| Dossier | Rôle |
|---|---|
| `app/` | L'application : coque Rust (`src/`) et interface (`ui/`) |
| `audio-engine/` | Le moteur d'effets : capture le son de l'app, le traite, le rejoue |
| `jam-server/` | Le serveur de Jam (Node 22+, `pnpm`), déployable avec son `Dockerfile` |

`app` et `audio-engine` doivent rester côte à côte : le premier dépend du second par chemin relatif.

### Ce qui change selon le système

| | macOS | Windows |
|---|---|---|
| Vue web | WebKit | WebView2 |
| Jeton de session | Trousseau | Gestionnaire d'identification |
| Capture du son | Tap Core Audio (coupe le son d'origine) | WASAPI par processus, volume de session abaissé puis compensé |
| Pastille de titre | Calques Core Animation | Fenêtre en couches dessinée pixel par pixel |
| Barre de titre | Intégrée à l'interface | Native |

## Démarrer

Sauf mention contraire, les commandes se lancent depuis le dossier `app/`.

### 1. Créer une app Spotify

Dans le [tableau de bord développeur](https://developer.spotify.com/dashboard), crée une app avec l'adresse de retour :

```
http://127.0.0.1:8888/callback
```

Au premier lancement, SpotiRust demande son **Client ID**. Aucun secret n'est demandé ni stocké.

Pour l'intégrer à ton build, copie `app/.env.example` en `app/.env` et renseigne `SPOTIFY_CLIENT_ID` : les scripts de build le reprennent, et le fichier reste hors du dépôt.

### 2. macOS

```bash
sh scripts/bundle.sh
```

```bash
open dist/SpotiRust.app
```

### 3. Windows

Il faut Rust (chaîne MSVC) et les Build Tools de Visual Studio avec « Développement Desktop en C++ ».

```powershell
cargo run
```

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1
```

La version finale se trouve dans `dist-windows\SpotiRust.exe`.

### 4. Serveur de Jam (facultatif)

```bash
cd ../jam-server && pnpm install && pnpm start
```

Variables : `PORT` (3000 par défaut) et `ALLOWED_ORIGIN`.

## Ménager l'API de Spotify

Spotify bloque vite une app trop bavarde, parfois pendant de longues minutes. SpotiRust se freine donc lui-même :

- **Budget** : 40 lectures par fenêtre de 30 secondes, pas plus.
- **Blocage local** : après un refus, plus aucun appel ne part avant la fin du délai imposé.
- **Cache à deux étages** : mémoire pour la session, disque (96 Mo) pour le long terme. L'interface affiche la dernière réponse connue, puis vérifie.
- **Index des likes** : gardé sur disque, il évite de reparcourir toute la bibliothèque à chaque page artiste.

## Sécurité

- Le jeton vit dans le coffre du système, jamais dans un fichier ni dans le `localStorage`.
- Connexion OAuth avec PKCE : pas de secret client dans l'app.
- Politique de sécurité de contenu stricte sur l'interface.
- Les journaux ne contiennent ni jeton ni nom de titre.
- Aucune API interne de Spotify, aucun contournement de la protection des contenus.

## Vérifier

```bash
cargo test
```

```bash
cargo check --target x86_64-pc-windows-msvc
```

## État

Testé sur les versions 1.5.0 et 1.6.0.

| Partie | macOS | Windows |
|---|---|---|
| Lecture, bibliothèque, paroles, Jam | Testé | Testé |
| Effets sonores | Testé | Testé |
| Pastille de titre | Testé | Testé |
| SB'Music en secours (1.6.0) | À tester | À tester |

## Licence

[MIT](LICENSE).

Projet personnel, sans lien avec Spotify. Un compte Premium est nécessaire pour la lecture.
