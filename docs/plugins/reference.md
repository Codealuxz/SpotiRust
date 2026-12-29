# Référence

## `plugin.json`

| Champ | Obligatoire | Description |
|---|---|---|
| `id` | oui | Identifiant unique : minuscules, chiffres, `-` et `_`, 48 caractères au plus. Sert de clé aux réglages enregistrés : ne le change pas. |
| `name` | oui | Nom affiché. |
| `version` | non | Affichée sur la carte (`1.2.0`). |
| `author` | non | Affiché sur la carte. |
| `description` | non | Une ou deux phrases, affichées sur la carte et sur le widget de la page Effets. |
| `homepage` | non | Adresse du projet. |
| `effect` | non | Chemin du `.wasm`, relatif au dossier (`effect.wasm`). |
| `script` | non | Chemin du module JavaScript (`plugin.js`). |
| `style` | non | Chemin d'une feuille CSS (`style.css`). |
| `icon` | non | Icône carrée (`icon.svg`), affichée à côté du nom. 64 Ko au plus pour la Boutique. |
| `image` | non | Image 16:9 (`cover.svg`), en haut de la carte de la Boutique. 512 Ko au plus. |
| `platforms` | non | Où le plugin marche : `["desktop", "mobile"]`, `["desktop"]` (PC seulement) ou `["mobile"]` (iPhone et Android). Sans le champ : partout. La Boutique l'affiche et n'installe pas sur PC un plugin mobile seulement. |

Un plugin a au moins un `effect` ou un `script`. Le fichier fait 64 Ko au plus.

## Chargement et rechargement

- SpotiRust relit le dossier des plugins toutes les 1,2 secondes. Un plugin est rechargé quand `plugin.json` ou l'un des fichiers qu'il nomme change de date de modification.
- Un dossier supprimé retire le plugin. Ses réglages restent enregistrés et reviennent s'il est réinstallé.
- L'état (activé ou non, valeurs des réglages, place sur la page Effets) est enregistré dans `plugins.json`, à côté du dossier `plugins`.
- Deux dossiers avec le même `id` : le premier trouvé gagne, l'autre est signalé dans le journal.

## Fichiers servis à l'interface

L'interface charge les fichiers d'un plugin à l'adresse `/plugins/<id>/<chemin>`. Seuls ces types sont servis : `.js`, `.mjs`, `.css`, `.json`, `.svg`, `.png`, `.jpg`, `.webp`, `.woff2`. Un chemin qui sort du dossier du plugin (`..`, lien symbolique vers ailleurs) est refusé. Les sources Rust et `target/` ne sont jamais servis.

## Interface binaire des effets (ABI 1)

Le kit génère tout ça avec `export_effect!`. Cette partie sert à écrire un effet dans un autre langage qui compile en WebAssembly (C, Zig, AssemblyScript…).

Le module doit :

- n'avoir **aucun import** (ni WASI, ni fonction de l'hôte) ;
- exporter sa mémoire sous le nom `memory` ;
- exporter ces fonctions :

| Export | Signature | Rôle |
|---|---|---|
| `spotirust_abi` | `() -> i32` | Renvoie `1`. |
| `spotirust_describe` | `() -> i64` | Adresse (32 bits de poids fort) et longueur (32 bits de poids faible) d'un texte JSON UTF-8 qui décrit les réglages. |
| `spotirust_buffer` | `() -> i32` | Adresse du tampon d'échange : au moins 256 trames de 2 `f32` (2 Ko), gauche et droite entrelacés. |
| `spotirust_prepare` | `(f32)` | Fréquence d'échantillonnage. Appelée avant tout traitement. |
| `spotirust_set` | `(i32, f32)` | Réglage numéro `i` (ordre de la description), valeur déjà bornée par l'hôte. |
| `spotirust_process` | `(i32)` | Traite sur place `n` trames du tampon (`n` ≤ 256). |
| `spotirust_reset` | `()` | Facultatif : vide les mémoires. |
| `spotirust_outputs` | `() -> i32` | Obligatoire si la description déclare des sorties : adresse d'un tableau de `output_count` `f32`, relu après chaque `spotirust_process`. |

Description attendue :

```json
{
  "abi": 1,
  "block": 256,
  "params": [
    { "id": "rate", "name": "Vitesse", "kind": "slider", "min": 0.5, "max": 16, "default": 5,
      "step": 0, "log": true, "unit": "Hz", "hint": "", "options": [] }
  ],
  "outputs": [ { "id": "level", "name": "Niveau" } ],
  "output_count": 1
}
```

`outputs` et `output_count` sont facultatifs (aucune sortie par défaut). `kind` vaut `slider`, `toggle` ou `choice`. Pour `choice`, `options` liste les libellés et la valeur reçue est l'indice. `step` à 0 veut dire continu.

### Appels de l'hôte

1. Chargement : validation et traduction complète du module, puis `spotirust_abi` et `spotirust_describe`.
2. Par instance : `spotirust_buffer`, `spotirust_prepare`, puis `spotirust_set` pour chaque réglage.
3. À l'activation : `spotirust_reset`.
4. En lecture, tous les 128 trames : `spotirust_set` pour les réglages qui ont changé, puis `spotirust_process(128)`.

## Limites

| Limite | Valeur | Au-delà |
|---|---|---|
| Taille d'un `.wasm` | 16 Mo | Refusé au chargement. |
| Description des réglages | 64 Ko | Refusé au chargement. |
| Calcul par bloc de 128 trames | environ 40 millions d'instructions | L'effet est retiré, coupé, l'erreur affichée. |
| Valeur d'échantillon renvoyée | ±4 | Ramenée à ±4. `NaN` et infini deviennent 0. |
| Retard ajouté par les effets de plugins | 128 trames (≈ 3 ms), quel que soit leur nombre | — |

## Ordre de traitement

```
son du lecteur → effets intégrés (égaliseur, graves, écho…) → effets de plugins → volume → sortie
```

Les effets de plugins s'enchaînent dans l'ordre de leurs cartes sur **Son › Effets**. Glisse une carte par sa poignée (ou utilise les flèches du clavier sur la poignée) pour changer cet ordre. Les effets intégrés gardent leur ordre de traitement fixe : déplacer leurs cartes ne change que la disposition de la page.

## Sécurité

**Effets audio : isolés.** Le `.wasm` est exécuté par [wasmi](https://github.com/wasmi-labs/wasmi), un interpréteur WebAssembly écrit en Rust. Le module ne reçoit aucune fonction de l'hôte : il ne peut ni lire de fichier, ni ouvrir de connexion, ni voir la mémoire de SpotiRust. Il ne voit que sa propre mémoire et le bloc de son qu'on y copie. Un effet qui plante, lit hors de sa mémoire ou boucle sans fin déclenche une erreur rattrapée par le moteur : il est retiré de la chaîne et la lecture continue.

**Scripts : pas isolés.** Un script s'exécute dans la page de SpotiRust. Il a accès à tout ce qu'elle voit, y compris les requêtes Spotify faites en ton nom. La politique de sécurité de la page l'empêche de charger du code venu d'Internet et limite le réseau aux services de Spotify, mais un script malveillant pourrait quand même modifier ta bibliothèque. **N'installe que des scripts dont tu connais l'auteur ou que tu as lus.**

**Fichiers.** Le serveur local ne sert que les fichiers d'un plugin installé, dans son dossier, et des types listés plus haut.
