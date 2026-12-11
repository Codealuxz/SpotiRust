//! Briques de traitement du signal prêtes à l'emploi : filtres, lignes de retard, oscillateurs, lissage.

use std::f32::consts::{PI, TAU};

pub fn db_to_gain(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

pub fn gain_to_db(gain: f32) -> f32 {
    20.0 * gain.abs().max(1e-9).log10()
}

/// Mélange `dry` et `wet` : 0 rend le son d'origine, 1 le son traité.
pub fn mix(dry: f32, wet: f32, amount: f32) -> f32 {
    dry + (wet - dry) * amount
}

/// Saturation douce : linéaire près de zéro, tend vers ±1 sans jamais le dépasser.
pub fn soft_clip(sample: f32) -> f32 {
    sample.tanh()
}

/// Écrêtage net à ±`limit`.
pub fn hard_clip(sample: f32, limit: f32) -> f32 {
    sample.clamp(-limit, limit)
}

/// Valeur qui rejoint sa cible en douceur : à utiliser pour tout réglage appliqué au son,
/// sinon un potard tourné vite fait des craquements.
#[derive(Clone, Copy, Debug)]
pub struct Smoothed {
    value: f32,
    target: f32,
    coefficient: f32,
}

impl Default for Smoothed {
    fn default() -> Self {
        Self { value: 0.0, target: 0.0, coefficient: 1.0 }
    }
}

impl Smoothed {
    pub fn new(value: f32) -> Self {
        Self { value, target: value, coefficient: 1.0 }
    }

    /// Temps pour parcourir environ 63 % de l'écart.
    pub fn prepare(&mut self, sample_rate: f32, seconds: f32) {
        self.coefficient = if seconds > 0.0 { 1.0 - (-1.0 / (seconds * sample_rate)).exp() } else { 1.0 };
    }

    pub fn set(&mut self, target: f32) {
        self.target = target;
    }

    /// Saute directement à la cible, sans glissement.
    pub fn jump(&mut self, value: f32) {
        self.value = value;
        self.target = value;
    }

    pub fn next(&mut self) -> f32 {
        self.value += (self.target - self.value) * self.coefficient;
        self.value
    }

    pub fn value(&self) -> f32 {
        self.value
    }
}

/// Filtre à un pôle : passe-bas ou passe-haut doux, très économe.
#[derive(Clone, Copy, Debug, Default)]
pub struct OnePole {
    coefficient: f32,
    state: f32,
}

impl OnePole {
    pub fn set(&mut self, sample_rate: f32, cutoff: f32) {
        let cutoff = cutoff.clamp(1.0, sample_rate * 0.49);
        self.coefficient = 1.0 - (-TAU * cutoff / sample_rate).exp();
    }

    pub fn lowpass(&mut self, input: f32) -> f32 {
        self.state += (input - self.state) * self.coefficient;
        self.state
    }

    pub fn highpass(&mut self, input: f32) -> f32 {
        input - self.lowpass(input)
    }

    pub fn reset(&mut self) {
        self.state = 0.0;
    }
}

/// Forme d'un [`Biquad`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FilterShape {
    LowPass,
    HighPass,
    BandPass,
    Notch,
    /// Cloche : `gain_db` monte ou creuse autour de la fréquence.
    Peak { gain_db: f32 },
    LowShelf { gain_db: f32 },
    HighShelf { gain_db: f32 },
    AllPass,
}

/// Filtre du second ordre (formules RBJ). `q` vaut 0,707 pour une pente neutre.
#[derive(Clone, Copy, Debug)]
pub struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl Default for Biquad {
    fn default() -> Self {
        Self { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.0, z1: 0.0, z2: 0.0 }
    }
}

impl Biquad {
    pub fn new(shape: FilterShape, sample_rate: f32, frequency: f32, q: f32) -> Self {
        let mut filter = Self::default();
        filter.set(shape, sample_rate, frequency, q);
        filter
    }

    /// Change les coefficients sans vider la mémoire du filtre : appelable pendant la lecture.
    pub fn set(&mut self, shape: FilterShape, sample_rate: f32, frequency: f32, q: f32) {
        let frequency = frequency.clamp(10.0, sample_rate * 0.49);
        let q = q.max(0.05);
        let omega = TAU * frequency / sample_rate;
        let (sin, cos) = omega.sin_cos();
        let alpha = sin / (2.0 * q);
        let amp = |gain_db: f32| 10f32.powf(gain_db / 40.0);
        let (b0, b1, b2, a0, a1, a2) = match shape {
            FilterShape::LowPass => ((1.0 - cos) / 2.0, 1.0 - cos, (1.0 - cos) / 2.0, 1.0 + alpha, -2.0 * cos, 1.0 - alpha),
            FilterShape::HighPass => ((1.0 + cos) / 2.0, -(1.0 + cos), (1.0 + cos) / 2.0, 1.0 + alpha, -2.0 * cos, 1.0 - alpha),
            FilterShape::BandPass => (alpha, 0.0, -alpha, 1.0 + alpha, -2.0 * cos, 1.0 - alpha),
            FilterShape::Notch => (1.0, -2.0 * cos, 1.0, 1.0 + alpha, -2.0 * cos, 1.0 - alpha),
            FilterShape::AllPass => (1.0 - alpha, -2.0 * cos, 1.0 + alpha, 1.0 + alpha, -2.0 * cos, 1.0 - alpha),
            FilterShape::Peak { gain_db } => {
                let a = amp(gain_db);
                (1.0 + alpha * a, -2.0 * cos, 1.0 - alpha * a, 1.0 + alpha / a, -2.0 * cos, 1.0 - alpha / a)
            }
            FilterShape::LowShelf { gain_db } => {
                let a = amp(gain_db);
                let root = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) - (a - 1.0) * cos + root),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
                    a * ((a + 1.0) - (a - 1.0) * cos - root),
                    (a + 1.0) + (a - 1.0) * cos + root,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cos),
                    (a + 1.0) + (a - 1.0) * cos - root,
                )
            }
            FilterShape::HighShelf { gain_db } => {
                let a = amp(gain_db);
                let root = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) + (a - 1.0) * cos + root),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
                    a * ((a + 1.0) + (a - 1.0) * cos - root),
                    (a + 1.0) - (a - 1.0) * cos + root,
                    2.0 * ((a - 1.0) - (a + 1.0) * cos),
                    (a + 1.0) - (a - 1.0) * cos - root,
                )
            }
        };
        self.b0 = b0 / a0;
        self.b1 = b1 / a0;
        self.b2 = b2 / a0;
        self.a1 = a1 / a0;
        self.a2 = a2 / a0;
    }

    pub fn process(&mut self, input: f32) -> f32 {
        let output = self.b0 * input + self.z1;
        self.z1 = self.b1 * input - self.a1 * output + self.z2;
        self.z2 = self.b2 * input - self.a2 * output;
        output
    }

    pub fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }
}

/// Ligne de retard avec lecture entre deux échantillons : écho, chorus, flanger, réverbération.
#[derive(Clone, Debug, Default)]
pub struct DelayLine {
    buffer: Vec<f32>,
    write: usize,
}

impl DelayLine {
    /// Réserve de quoi retarder jusqu'à `max_seconds`. À appeler dans [`crate::Effect::prepare`], jamais dans `process`.
    pub fn prepare(&mut self, sample_rate: f32, max_seconds: f32) {
        let length = (sample_rate * max_seconds.max(0.0)) as usize + 4;
        self.buffer = vec![0.0; length];
        self.write = 0;
    }

    pub fn push(&mut self, sample: f32) {
        if self.buffer.is_empty() {
            return;
        }
        self.buffer[self.write] = sample;
        self.write = (self.write + 1) % self.buffer.len();
    }

    /// Lit l'échantillon poussé il y a `delay` échantillons (fractionnaire, interpolation linéaire).
    pub fn read(&self, delay: f32) -> f32 {
        let length = self.buffer.len();
        if length < 4 {
            return 0.0;
        }
        let delay = delay.clamp(1.0, (length - 2) as f32);
        let position = self.write as f32 + length as f32 - delay;
        let base = position.floor();
        let fraction = position - base;
        let first = self.buffer[base as usize % length];
        let second = self.buffer[(base as usize + 1) % length];
        first + (second - first) * fraction
    }

    pub fn clear(&mut self) {
        self.buffer.fill(0.0);
    }
}

/// Forme d'onde d'un [`Lfo`].
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Wave {
    #[default]
    Sine,
    Triangle,
    Square,
    Saw,
}

/// Oscillateur lent, de -1 à 1 : trémolo, vibrato, auto-pan, balayage de filtre.
#[derive(Clone, Copy, Debug, Default)]
pub struct Lfo {
    phase: f32,
    step: f32,
    pub wave: Wave,
}

impl Lfo {
    pub fn set(&mut self, sample_rate: f32, frequency: f32) {
        self.step = frequency.max(0.0) / sample_rate;
    }

    /// Décale la phase (0 à 1) : utile pour un canal en avance sur l'autre.
    pub fn at(&self, offset: f32) -> f32 {
        let phase = (self.phase + offset).fract();
        match self.wave {
            Wave::Sine => (phase * TAU).sin(),
            Wave::Triangle => 1.0 - 4.0 * (phase - 0.5).abs(),
            Wave::Square => {
                if phase < 0.5 { 1.0 } else { -1.0 }
            }
            Wave::Saw => 2.0 * phase - 1.0,
        }
    }

    pub fn next(&mut self) -> f32 {
        let value = self.at(0.0);
        self.phase = (self.phase + self.step).fract();
        value
    }

    pub fn reset(&mut self) {
        self.phase = 0.0;
    }
}

/// Suiveur d'enveloppe : niveau du signal, avec une attaque et un relâchement en secondes.
#[derive(Clone, Copy, Debug, Default)]
pub struct Envelope {
    attack: f32,
    release: f32,
    level: f32,
}

impl Envelope {
    pub fn set(&mut self, sample_rate: f32, attack_seconds: f32, release_seconds: f32) {
        let coefficient = |seconds: f32| if seconds > 0.0 { (-1.0 / (seconds * sample_rate)).exp() } else { 0.0 };
        self.attack = coefficient(attack_seconds);
        self.release = coefficient(release_seconds);
    }

    pub fn next(&mut self, input: f32) -> f32 {
        let input = input.abs();
        let coefficient = if input > self.level { self.attack } else { self.release };
        self.level = input + (self.level - input) * coefficient;
        self.level
    }

    pub fn level(&self) -> f32 {
        self.level
    }
}

/// Panoramique à puissance constante : `position` de -1 (gauche) à 1 (droite).
pub fn pan(sample: f32, position: f32) -> [f32; 2] {
    let angle = (position.clamp(-1.0, 1.0) + 1.0) * PI / 4.0;
    [sample * angle.cos(), sample * angle.sin()]
}

/// Sépare le centre (mid) et les côtés (side), et inversement.
pub fn to_mid_side([left, right]: [f32; 2]) -> [f32; 2] {
    [(left + right) * 0.5, (left - right) * 0.5]
}

pub fn from_mid_side([mid, side]: [f32; 2]) -> [f32; 2] {
    [mid + side, mid - side]
}

/// Transformée de Fourier rapide (radix 2) sur `size` points, `size` puissance de deux.
pub struct Fft {
    size: usize,
    cos: Vec<f32>,
    sin: Vec<f32>,
    reversed: Vec<usize>,
}

impl Fft {
    pub fn new(size: usize) -> Self {
        assert!(size.is_power_of_two() && size >= 2, "taille de FFT : puissance de deux");
        let bits = size.trailing_zeros();
        let reversed = (0..size).map(|index| index.reverse_bits() >> (usize::BITS - bits)).collect();
        let half = size / 2;
        let angle = |index: usize| -2.0 * core::f32::consts::PI * index as f32 / size as f32;
        Self { size, cos: (0..half).map(|index| angle(index).cos()).collect(), sin: (0..half).map(|index| angle(index).sin()).collect(), reversed }
    }

    pub fn size(&self) -> usize {
        self.size
    }

    /// Transforme sur place les parties réelles et imaginaires.
    pub fn process(&self, re: &mut [f32], im: &mut [f32]) {
        let size = self.size;
        for index in 0..size {
            let other = self.reversed[index];
            if other > index {
                re.swap(index, other);
                im.swap(index, other);
            }
        }
        let mut length = 2;
        while length <= size {
            let step = size / length;
            for start in (0..size).step_by(length) {
                for offset in 0..length / 2 {
                    let (cos, sin) = (self.cos[offset * step], self.sin[offset * step]);
                    let (a, b) = (start + offset, start + offset + length / 2);
                    let tr = re[b] * cos - im[b] * sin;
                    let ti = re[b] * sin + im[b] * cos;
                    re[b] = re[a] - tr;
                    im[b] = im[a] - ti;
                    re[a] += tr;
                    im[a] += ti;
                }
            }
            length *= 2;
        }
    }
}

/// Spectre glissant d'un signal mono : fenêtre de Hann, un nouveau spectre tous les `hop` échantillons.
///
/// ```ignore
/// if self.spectrum.push(0.5 * (left + right)) {
///     let level = self.spectrum.magnitudes()[bin];
/// }
/// ```
pub struct Spectrum {
    fft: Fft,
    window: Vec<f32>,
    history: Vec<f32>,
    write: usize,
    hop: usize,
    since: usize,
    re: Vec<f32>,
    im: Vec<f32>,
    magnitudes: Vec<f32>,
}

impl Spectrum {
    pub fn new(size: usize, hop: usize) -> Self {
        let window = (0..size).map(|index| 0.5 - 0.5 * (2.0 * core::f32::consts::PI * index as f32 / size as f32).cos()).collect();
        Self { fft: Fft::new(size), window, history: vec![0.0; size], write: 0, hop: hop.max(1), since: 0, re: vec![0.0; size], im: vec![0.0; size], magnitudes: vec![0.0; size / 2] }
    }

    /// Ajoute un échantillon. Renvoie `true` quand un nouveau spectre est prêt.
    pub fn push(&mut self, sample: f32) -> bool {
        let size = self.fft.size();
        self.history[self.write] = sample;
        self.write = (self.write + 1) % size;
        self.since += 1;
        if self.since < self.hop {
            return false;
        }
        self.since = 0;
        for index in 0..size {
            self.re[index] = self.history[(self.write + index) % size] * self.window[index];
            self.im[index] = 0.0;
        }
        self.fft.process(&mut self.re, &mut self.im);
        let scale = 4.0 / size as f32;
        for (bin, magnitude) in self.magnitudes.iter_mut().enumerate() {
            *magnitude = (self.re[bin] * self.re[bin] + self.im[bin] * self.im[bin]).sqrt() * scale;
        }
        true
    }

    /// Amplitude de chaque case de fréquence, de 0 à la moitié de la fréquence d'échantillonnage.
    pub fn magnitudes(&self) -> &[f32] {
        &self.magnitudes
    }

    /// Fréquence centrale de la case `bin`.
    pub fn bin_frequency(&self, bin: usize, sample_rate: f32) -> f32 {
        bin as f32 * sample_rate / self.fft.size() as f32
    }

    pub fn clear(&mut self) {
        self.history.fill(0.0);
        self.magnitudes.fill(0.0);
        self.since = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lowpass_lets_dc_through() {
        let mut filter = Biquad::new(FilterShape::LowPass, 48_000.0, 1_000.0, 0.707);
        let mut out = 0.0;
        for _ in 0..10_000 {
            out = filter.process(1.0);
        }
        assert!((out - 1.0).abs() < 1e-3);
    }

    #[test]
    fn delay_returns_what_was_pushed() {
        let mut line = DelayLine::default();
        line.prepare(1_000.0, 1.0);
        for index in 0..100 {
            line.push(index as f32);
        }
        assert_eq!(line.read(10.0), 90.0);
    }

    #[test]
    fn smoothing_reaches_target() {
        let mut value = Smoothed::new(0.0);
        value.prepare(48_000.0, 0.01);
        value.set(1.0);
        for _ in 0..48_000 {
            value.next();
        }
        assert!((value.value() - 1.0).abs() < 1e-4);
    }

    #[test]
    fn spectrum_finds_a_sine() {
        let rate = 48_000.0;
        let mut spectrum = Spectrum::new(1024, 1024);
        let mut ready = false;
        for index in 0..1024 {
            ready = spectrum.push((2.0 * core::f32::consts::PI * 3_000.0 * index as f32 / rate).sin());
        }
        assert!(ready);
        let peak = spectrum.magnitudes().iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).map(|(bin, _)| bin).unwrap();
        assert!((spectrum.bin_frequency(peak, rate) - 3_000.0).abs() < 50.0);
        assert!((spectrum.magnitudes()[peak] - 1.0).abs() < 0.2, "{}", spectrum.magnitudes()[peak]);
    }
}
