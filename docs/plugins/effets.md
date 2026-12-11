# Écrire un effet audio

Un effet est une structure Rust qui reçoit le son trame par trame et le rend transformé. Le kit `spotirust-plugin` (dans [`plugins/sdk`](../../plugins/sdk)) fait tout le reste : interface avec le moteur, réglages, curseurs dans l'app.

## Le squelette

```rust
use spotirust_plugin::prelude::*;

#[derive(Default)]
struct Gain {
    gain: Smoothed,
}

impl Effect for Gain {
    fn params() -> Vec<Param> {
        vec![Param::new("gain", "Volume").range(-24.0, 12.0).default(0.0).unit("dB")]
    }

    fn prepare(&mut self, sample_rate: f32) {
        self.gain.prepare(sample_rate, 0.02);
    }

    fn set(&mut self, id: &str, value: f32) {
        if id == "gain" {
            self.gain.set(db_to_gain(value));
        }
    }

    fn process(&mut self, [left, right]: [f32; 2]) -> [f32; 2] {
        let gain = self.gain.next();
        [left * gain, right * gain]
    }
}

export_effect!(Gain);
```

`Cargo.toml` doit déclarer une bibliothèque `cdylib` :

```toml
[lib]
crate-type = ["cdylib"]

[dependencies]
spotirust-plugin = { path = "<dépôt>/plugins/sdk" }
```

`plugin.sh new` écrit tout ça pour toi.

## Le cycle de vie

| Méthode | Quand | Ce qu'on y fait |
|---|---|---|
| `params()` | Au chargement | Déclarer les réglages. L'app en tire les curseurs. |
| `Default` | À la création | État de départ. Puis chaque réglage reçoit sa valeur par `set`. |
| `prepare(sample_rate)` | Avant le premier son, et si la fréquence change | Calculer les coefficients, réserver la mémoire (`DelayLine::prepare`). |
| `set(id, value)` | Au démarrage, puis à chaque curseur bougé | Ranger la valeur. Elle est déjà bornée par `range`. |
| `reset()` | À l'activation du plugin | Vider les mémoires (filtres, retards) pour repartir du silence. |
| `process(frame)` | 44 100 à 96 000 fois par seconde | Transformer une trame `[gauche, droite]`. |
| `process_block(frames)` | Par blocs, à la place de `process` | Facultatif : réécris-la si traiter tout un bloc d'un coup est plus simple. |

> Attention : `set` peut arriver **avant** `prepare`. Si un réglage dépend de la fréquence d'échantillonnage, garde la valeur et recalcule-la dans `prepare` (voir `tremolo`).

### Règles du temps réel

`process` tourne dans le fil audio. Pour qu'il ne craque jamais :

- **Pas d'allocation** dans `process` : pas de `Vec::new`, `push`, `format!`, `Box`. Réserve tout dans `prepare`.
- **Lisse tout ce qui s'entend** : un gain ou une fréquence qui saute fait un clic. Passe par `Smoothed`.
- **Pas de `panic!`** : un plugin qui panique est retiré du moteur. Préfère `clamp`, `min`, `max`.
- **Le son est en `f32`, de -1 à 1.** Le moteur ramène toute valeur au-delà de ±4 et remplace `NaN`/infini par du silence, mais ne compte pas dessus.

## Les réglages

```rust
Param::new("cutoff", "Coupure").range(20.0, 20_000.0).default(1_000.0).unit("Hz").log()
Param::new("mix", "Mélange").default(0.5).hint("0 : son d'origine, 1 : son traité")
Param::new("steps", "Crans").range(1.0, 16.0).default(4.0).step(1.0)
Param::toggle("sync", "Calé sur le tempo")
Param::choice("shape", "Forme", &["Sinus", "Triangle", "Carré"])
```

| Constructeur / option | Effet |
|---|---|
| `Param::new(id, nom)` | Curseur de 0 à 1, défaut 0. |
| `Param::toggle(id, nom)` | Interrupteur : reçoit 0 ou 1. |
| `Param::choice(id, nom, &[…])` | Rangée de boutons : reçoit l'indice (0, 1, 2…) en `f32`. |
| `.range(min, max)` | Bornes. La valeur est toujours bornée avant `set`. |
| `.default(v)` | Valeur de départ, et celle du double-clic sur le curseur. |
| `.step(s)` | Crans : la valeur est arrondie au multiple de `s`. |
| `.unit("Hz")` | Unité affichée après la valeur. |
| `.log()` | Curseur logarithmique (chaque octave a la même place). Exige `min > 0`. |
| `.hint("…")` | Phrase d'aide sous le curseur. |

L'identifiant (`id`) est ce que reçoit `set` et ce que le script utilise (`spotirust.effect.set("cutoff", 800)`). Change-le et les valeurs enregistrées par l'utilisateur sont perdues : garde-le stable.

Les valeurs choisies sont enregistrées par SpotiRust et rendues au plugin au prochain lancement.

## La boîte à outils `dsp`

Tout est dans `prelude`. Chaque outil est petit, sans allocation après sa préparation.

### Conversions et mélange

| Fonction | Rôle |
|---|---|
| `db_to_gain(db)` / `gain_to_db(gain)` | Décibels ↔ facteur. `db_to_gain(-6.0) ≈ 0.5`. |
| `mix(dry, wet, amount)` | Fondu entre son d'origine et son traité. |
| `soft_clip(x)` | Saturation douce (`tanh`) : chaude, jamais au-delà de ±1. |
| `hard_clip(x, limit)` | Écrêtage net. |
| `pan(sample, position)` | Mono vers stéréo, `-1` gauche, `1` droite, puissance constante. |
| `to_mid_side` / `from_mid_side` | Centre et côtés : élargir la stéréo, isoler la voix au centre. |

### `Smoothed` : une valeur qui glisse

```rust
self.cutoff.prepare(sample_rate, 0.05); // 50 ms pour rejoindre la cible
self.cutoff.set(value);                 // dans set()
let cutoff = self.cutoff.next();        // dans process(), une fois par trame
```

`jump(v)` saute directement à la valeur, `value()` lit sans avancer.

### `OnePole` : filtre doux et économe

```rust
self.tone.set(sample_rate, 3_000.0);
let dark = self.tone.lowpass(sample);
let thin = self.tone.highpass(sample);
```

### `Biquad` : le filtre à tout faire

```rust
let mut filter = Biquad::new(FilterShape::LowPass, sample_rate, 800.0, 0.707);
filter.set(FilterShape::Peak { gain_db: 6.0 }, sample_rate, 2_500.0, 1.2); // pendant la lecture
let out = filter.process(sample);
```

Formes : `LowPass`, `HighPass`, `BandPass`, `Notch`, `AllPass`, `Peak { gain_db }`, `LowShelf { gain_db }`, `HighShelf { gain_db }`. `q` règle la pente (0,707 neutre, plus haut = plus pointu). Un filtre ne traite qu'un canal : prends-en deux pour la stéréo (`[Biquad; 2]`).

`set` ne vide pas la mémoire du filtre : tu peux balayer la fréquence en pleine lecture. Recalculer les coefficients a un coût (`sin`, `cos`, `pow`) : fais-le une fois par bloc ou quand la valeur change, pas à chaque trame.

### `DelayLine` : écho, chorus, flanger

```rust
self.line.prepare(sample_rate, 2.0);                // jusqu'à 2 s, dans prepare()
let echo = self.line.read(0.35 * sample_rate);      // il y a 350 ms
self.line.push(sample + echo * feedback);
```

`read` accepte un retard fractionnaire (interpolation linéaire) : idéal pour un retard modulé par un `Lfo`. Le retard est compté **avant** le `push` de la trame en cours.

### `Lfo` : oscillateur lent

```rust
self.lfo.set(sample_rate, 0.5);   // 0,5 Hz
self.lfo.wave = Wave::Triangle;   // Sine, Triangle, Square, Saw
let value = self.lfo.next();      // de -1 à 1
let other = self.lfo.at(0.25);    // même onde, un quart de cycle plus loin
```

### `Envelope` : suivre le niveau

```rust
self.follower.set(sample_rate, 0.005, 0.15); // attaque 5 ms, relâchement 150 ms
let level = self.follower.next(sample);
```

Base d'un compresseur, d'un noise gate, d'un auto-wah, d'un ducking.

### `Spectrum` et `Fft` : analyser le son

`Spectrum::new(taille, pas)` garde les derniers échantillons et recalcule un spectre (fenêtre de Hann) tous les `pas` échantillons. `push(échantillon)` renvoie `true` quand un nouveau spectre est prêt ; `magnitudes()` donne l'amplitude de chaque case, `bin_frequency(case, fréquence)` sa fréquence. `Fft` est la transformée seule, sur place, si tu veux gérer toi-même les fenêtres.

```rust
if self.spectrum.push(0.5 * (left + right)) {
    let grave = self.spectrum.magnitudes()[2..8].iter().copied().fold(0.0, f32::max);
}
```

Une FFT de 2048 points tous les 1024 échantillons coûte environ 1 % d'un cœur.

## Publier des valeurs pour l'interface

Un effet peut mesurer au lieu de transformer. Déclare ses sorties avec `outputs()` et écris-les dans `publish()`, appelée après chaque bloc. Le script les lit avec `spotirust.effect.watch()`.

```rust
fn outputs() -> Vec<Output> {
    let mut outputs = Output::series("band", "Bande", 16); // band0 … band15
    outputs.push(Output::new("level", "Niveau"));
    outputs
}

fn publish(&mut self, values: &mut [f32]) {
    values[..16].copy_from_slice(&self.bands);
    values[16] = self.level;
}
```

Les valeurs non finies sont remplacées par 0. 256 sorties au plus. Pour un effet de pure mesure, renvoie la trame telle quelle dans `process` : le son n'est pas modifié. Les plugins **Visualiseur** et **Mode DJ** du catalogue en sont des exemples complets.

## Recettes

**Écho stéréo avec retour**

```rust
fn process(&mut self, frame: [f32; 2]) -> [f32; 2] {
    let delay = self.time.next() * self.sample_rate;
    let mut out = frame;
    for channel in 0..2 {
        let echo = self.lines[channel].read(delay);
        self.lines[channel].push(frame[channel] + echo * self.feedback);
        out[channel] = mix(frame[channel], echo, self.wet);
    }
    out
}
```

**Élargisseur stéréo**

```rust
fn process(&mut self, frame: [f32; 2]) -> [f32; 2] {
    let [mid, side] = to_mid_side(frame);
    from_mid_side([mid, side * self.width.next()])
}
```

**Compresseur simple**

```rust
fn process(&mut self, [left, right]: [f32; 2]) -> [f32; 2] {
    let level = self.follower.next(left.abs().max(right.abs()));
    let over = gain_to_db(level) - self.threshold_db;
    let gain = if over > 0.0 { db_to_gain(-over * (1.0 - 1.0 / self.ratio)) } else { 1.0 };
    [left * gain, right * gain]
}
```

## Mettre au point

- **Tests natifs** : ton effet est du Rust ordinaire. Écris des `#[test]` qui appellent `process` et lance `cargo test` (le kit compile aussi pour ton ordinateur).
- **Mesurer le coût** : depuis `audio-engine`, `SPOTIRUST_PLUGIN=chemin/effet.wasm cargo test --release plugin_cost -- --ignored --nocapture` joue 10 s de son et affiche le pourcentage d'un cœur utilisé. À titre de repère, `lofi` coûte environ 1,3 %.
- **Erreurs** : si l'effet ne se charge pas ou est retiré, la raison s'affiche en rouge sur sa carte dans Paramètres › Plugins, et dans le journal de l'app (`[plugins] …`).

## Performances

L'effet est exécuté par un interpréteur (sûr, mais plus lent que du code natif) : compte environ 5 à 15 fois le coût natif. Le profil `release` de `plugin.sh` active les optimisations maximales (`lto`, `opt-level = 3`). Le moteur accorde à chaque bloc un budget d'environ 40 millions d'instructions : un effet qui le dépasse est considéré comme bloqué et retiré.

Les plugins actifs ajoutent un retard fixe de 128 trames (environ 3 ms) au son, quel que soit leur nombre. Ils s'enchaînent dans l'ordre de leurs cartes sur la page **Son › Effets** (glisse une carte par sa poignée pour changer l'ordre), après les effets intégrés de SpotiRust et avant le volume.
