//! Chaîne d'effets stéréo en Rust pur. Toute la mémoire est réservée dans `Processor::new` :
//! `process` et `set_settings` peuvent être appelés depuis un rappel audio temps réel.

use std::array;
use std::f32::consts::FRAC_PI_2;
use std::f64::consts::{FRAC_1_SQRT_2, SQRT_2, TAU};

use crate::params::{MAX_BANDS, Settings};

pub const CEILING: f32 = 1.0;

const BLOCK_FRAMES: usize = 16;
const SMOOTHING_SECONDS: f32 = 0.05;
const DELAY_SMOOTHING_SECONDS: f32 = 0.15;
const SETTLED_RATIO: f32 = 1e-5;
const INPUT_LIMIT: f32 = 8.0;

const MIN_FILTER_HZ: f32 = 10.0;
const MAX_FILTER_RATE_RATIO: f32 = 0.45;
const BASS_FREQUENCY_HZ: f32 = 110.0;
const LOWPASS_OPEN_HZ: f32 = 20_000.0;
const LOWPASS_CLOSED_HZ: f32 = 350.0;

const DRY_LOSS_WITH_REVERB: f32 = 0.35;
const ECHO_FEEDBACK: f32 = 0.55;
const MAX_ECHO_SECONDS: f32 = 1.0;

const COMB_TUNINGS: [usize; 8] = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLPASS_TUNINGS: [usize; 4] = [556, 441, 341, 225];
const TUNING_SAMPLE_RATE: f32 = 44_100.0;
const STEREO_SPREAD: usize = 23;
const COMB_DAMPING: f32 = 0.25;
const ALLPASS_FEEDBACK: f32 = 0.5;

// Punch : les graves sont suivis par deux enveloppes, une vive et une lente. Leur écart marque l'attaque d'un kick,
// remontée d'autant ; entre deux coups, le grave est légèrement tassé, comme un compresseur à attaque lente.
const PUNCH_CROSSOVER_HZ: f32 = 140.0;
const PUNCH_FAST_ATTACK_SECONDS: f32 = 0.001;
const PUNCH_FAST_RELEASE_SECONDS: f32 = 0.05;
const PUNCH_SLOW_SECONDS: f32 = 0.12;
const PUNCH_BOOST: f32 = 2.2;
const PUNCH_SQUEEZE: f32 = 0.3;
const PUNCH_GAIN_SECONDS: f32 = 0.002;
const PUNCH_FLOOR: f32 = 1e-4;

// Enhance : rouvre le haut du spectre perdu par la compression (étagère d'air + exciter) et dégage le bas-médium.
const AIR_FREQUENCY_HZ: f32 = 11_000.0;
const AIR_MAX_DB: f32 = 4.0;
const DEBOUE_FREQUENCY_HZ: f32 = 320.0;
const DEBOUE_QUALITY: f64 = 0.7;
const DEBOUE_MAX_DB: f32 = -2.0;
const EXCITER_CROSSOVER_HZ: f32 = 6_000.0;
const EXCITER_DRIVE: f32 = 3.0;
const EXCITER_MAX_MIX: f32 = 0.3;
// Le son amélioré garde la sonie de l'original : mesure façon BS.1770 (les aigus pèsent plus), sans le grave,
// qui écraserait la mesure. Sans ça, « plus fort » passerait pour « meilleur ».
const MATCH_SECONDS: f32 = 0.5;
const MATCH_SHELF_HZ: f32 = 1_500.0;
const MATCH_SHELF_DB: f32 = 4.0;
const MATCH_FLOOR: f64 = 1e-9;
const MATCH_BLOCK_RATE: f64 = 0.01;
const MATCH_RANGE: (f64, f64) = (0.5, 1.5);

// Lo-fi : à fond, 4 bits et un échantillon tenu sur 12.
const LOFI_BITS_CLEAN: f32 = 16.0;
const LOFI_BITS_CRUSHED: f32 = 4.0;
const LOFI_HOLD_MAX: f32 = 12.0;


// Vinyle : craquements, souffle et un pleurage lent, dosés ensemble par un seul réglage.
const VINYL_CLICKS_PER_SECOND: f32 = 18.0;
const VINYL_CLICK_SECONDS: f32 = 0.0006;
const VINYL_CLICK_LEVEL: f32 = 0.22;
const VINYL_POP_CHANCE: f32 = 0.08;
const VINYL_HISS_LEVEL: f32 = 0.006;
const VINYL_HISS_HZ: f32 = 5_500.0;
const VINYL_WARMTH_HZ: f32 = 9_000.0;
// Pas de craquement sur un silence : la pause doit rester muette.
const VINYL_GATE_LEVEL: f32 = 0.004;
const VINYL_GATE_SECONDS: f32 = 0.08;

const LIMITER_LOOKAHEAD_SECONDS: f32 = 0.002;
const LIMITER_RELEASE_SECONDS: f32 = 0.25;
// Le grave est limité seul sous cette fréquence : un kick trop fort ne fait plus baisser la voix et les aigus.
const LIMITER_BASS_HZ: f32 = 150.0;
const LIMITER_BASS_RELEASE_SECONDS: f32 = 0.12;
const LIMITER_BASS_FLOOR: f32 = 0.1;

// Normalisation : niveau moyen visé, mesuré sur quelques secondes, et écart rattrapé au plus fort réglage.
// La hausse est bornée plus bas que la baisse : remonter un titre doux fait travailler le limiteur sur ses crêtes.
const LEVEL_TARGET_DB: f32 = -16.0;
const LEVEL_MAX_BOOST_DB: f32 = 9.0;
const LEVEL_MAX_CUT_DB: f32 = 14.0;
const LEVEL_WINDOW_SECONDS: f32 = 3.0;
const LEVEL_FALL_SECONDS: f32 = 2.0;
const LEVEL_RISE_SECONDS: f32 = 6.0;
// Sous ce niveau (silence, fondu), le gain reste où il est au lieu de remonter le souffle.
const LEVEL_GATE_DB: f32 = -45.0;
// La mesure ignore l'extrême grave, qui pèse beaucoup en énergie et peu à l'oreille.
const LEVEL_DETECTOR_HZ: f32 = 150.0;
// Place gardée avant les effets pour ce que graves et égaliseur ajoutent : la hausse s'entend en entier
// au lieu d'être reprise par le limiteur de sortie. Au-delà, le limiteur reste le filet de sécurité.
// Les 6 premiers dB passent sans rien baisser : un titre normalisé (−16 dB en moyenne) a déjà cette marge sous ses crêtes.
const BOOST_ALLOWANCE_DB: f32 = 6.0;
const BOOST_ROOM_MAX_DB: f32 = 18.0;
const UNPANNED: [f32; 4] = [1.0, 0.0, 1.0, 0.0];

#[derive(Clone, Copy)]
struct Smoothed {
    value: f32,
    target: f32,
    rate: f32,
}

impl Smoothed {
    fn new(value: f32, seconds: f32, steps_per_second: f32) -> Self {
        Self { value, target: value, rate: 1.0 - (-1.0 / (seconds * steps_per_second)).exp() }
    }

    fn snap(&mut self, value: f32) {
        self.value = value;
        self.target = value;
    }

    fn advance(&mut self) -> bool {
        if self.value == self.target {
            return false;
        }
        let gap = self.target - self.value;
        if gap.abs() <= SETTLED_RATIO * self.target.abs().max(1.0) {
            self.value = self.target;
        } else {
            self.value += gap * self.rate;
        }
        true
    }
}

#[derive(Clone, Copy)]
enum Shape {
    LowShelf,
    HighShelf,
    Peaking { quality: f64 },
    LowPass,
}

/// Filtre du second ordre (formules RBJ), forme directe II transposée, état par canal.
#[derive(Clone, Copy)]
struct Biquad {
    feedforward: [f64; 3],
    feedback: [f64; 2],
    state: [[f64; 2]; 2],
    active: bool,
}

impl Biquad {
    const BYPASSED: Self = Self { feedforward: [1.0, 0.0, 0.0], feedback: [0.0; 2], state: [[0.0; 2]; 2], active: false };

    fn tune(&mut self, shape: Shape, sample_rate: f32, frequency: f32, gain_db: f32) {
        let frequency = frequency.clamp(MIN_FILTER_HZ, sample_rate * MAX_FILTER_RATE_RATIO);
        let (sin, cos) = (TAU * f64::from(frequency) / f64::from(sample_rate)).sin_cos();
        let amplitude = 10f64.powf(f64::from(gain_db) / 40.0);
        let shelf_slope = 2.0 * amplitude.sqrt() * (sin / 2.0 * SQRT_2);
        let (above, below) = (amplitude + 1.0, amplitude - 1.0);

        let (feedforward, feedback) = match shape {
            Shape::LowShelf => (
                [
                    amplitude * (above - below * cos + shelf_slope),
                    2.0 * amplitude * (below - above * cos),
                    amplitude * (above - below * cos - shelf_slope),
                ],
                [above + below * cos + shelf_slope, -2.0 * (below + above * cos), above + below * cos - shelf_slope],
            ),
            Shape::HighShelf => (
                [
                    amplitude * (above + below * cos + shelf_slope),
                    -2.0 * amplitude * (below + above * cos),
                    amplitude * (above + below * cos - shelf_slope),
                ],
                [above - below * cos + shelf_slope, 2.0 * (below - above * cos), above - below * cos - shelf_slope],
            ),
            Shape::Peaking { quality } => {
                let alpha = sin / (2.0 * quality);
                (
                    [1.0 + alpha * amplitude, -2.0 * cos, 1.0 - alpha * amplitude],
                    [1.0 + alpha / amplitude, -2.0 * cos, 1.0 - alpha / amplitude],
                )
            }
            Shape::LowPass => {
                let alpha = sin / (2.0 * FRAC_1_SQRT_2);
                ([(1.0 - cos) / 2.0, 1.0 - cos, (1.0 - cos) / 2.0], [1.0 + alpha, -2.0 * cos, 1.0 - alpha])
            }
        };
        self.feedforward = feedforward.map(|coefficient| coefficient / feedback[0]);
        self.feedback = [feedback[1] / feedback[0], feedback[2] / feedback[0]];
        self.active = true;
    }

    fn bypass(&mut self) {
        self.state = [[0.0; 2]; 2];
        self.active = false;
    }

    fn process(&mut self, frame: [f64; 2]) -> [f64; 2] {
        if !self.active {
            return frame;
        }
        array::from_fn(|channel| {
            let input = frame[channel];
            let state = &mut self.state[channel];
            let output = self.feedforward[0] * input + state[0];
            state[0] = self.feedforward[1] * input - self.feedback[0] * output + state[1];
            state[1] = self.feedforward[2] * input - self.feedback[1] * output;
            output
        })
    }
}

fn band_shape(index: usize, count: usize) -> Shape {
    let quality = match count {
        0..=4 => 0.7,
        5..=8 => 1.1,
        _ => 1.6,
    };
    if index == 0 {
        Shape::LowShelf
    } else if index + 1 == count {
        Shape::HighShelf
    } else {
        Shape::Peaking { quality }
    }
}

/// Balayage gauche/droite à puissance constante (même loi que le `StereoPannerNode` du Web Audio) :
/// le canal qui s'efface est reporté sur l'autre au lieu d'être perdu.
struct Panner {
    phase: f64,
    gains: [f32; 4],
    targets: [f32; 4],
    steps: [f32; 4],
}

impl Panner {
    fn new() -> Self {
        Self { phase: 0.0, gains: UNPANNED, targets: UNPANNED, steps: [0.0; 4] }
    }

    fn retarget(&mut self, depth: f32, period_seconds: f32, block_seconds: f32) {
        self.gains = self.targets;
        self.phase = (self.phase + TAU * f64::from(block_seconds / period_seconds)) % TAU;
        let position = depth * self.phase.sin() as f32;
        self.targets = if position == 0.0 {
            UNPANNED
        } else if position < 0.0 {
            let (sin, cos) = ((position + 1.0) * FRAC_PI_2).sin_cos();
            [1.0, cos, sin, 0.0]
        } else {
            let (sin, cos) = (position * FRAC_PI_2).sin_cos();
            [cos, 0.0, 1.0, sin]
        };
        self.steps = array::from_fn(|index| (self.targets[index] - self.gains[index]) / BLOCK_FRAMES as f32);
    }

    fn process(&mut self, left: f32, right: f32) -> (f32, f32) {
        let [left_to_left, right_to_left, right_to_right, left_to_right] = self.gains;
        for (gain, step) in self.gains.iter_mut().zip(self.steps) {
            *gain += step;
        }
        (left * left_to_left + right * right_to_left, right * right_to_right + left * left_to_right)
    }
}

struct Echo {
    lines: [Box<[f32]>; 2],
    write: usize,
}

impl Echo {
    fn new(sample_rate: f32) -> Self {
        let length = (MAX_ECHO_SECONDS * sample_rate).ceil() as usize + 2;
        Self { lines: array::from_fn(|_| vec![0.0; length].into_boxed_slice()), write: 0 }
    }

    fn process(&mut self, input: [f32; 2], delay_frames: f32) -> [f32; 2] {
        let length = self.lines[0].len();
        let delay_frames = delay_frames.clamp(1.0, (length - 2) as f32);
        let whole = delay_frames as usize;
        let fraction = delay_frames - whole as f32;
        // `whole` est borné à `length - 2` : une soustraction suffit, sans division par échantillon.
        let mut newer = self.write + length - whole;
        if newer >= length {
            newer -= length;
        }
        let older = if newer == 0 { length - 1 } else { newer - 1 };

        let wet = array::from_fn(|channel| {
            let line = &mut self.lines[channel];
            let delayed = line[newer] + (line[older] - line[newer]) * fraction;
            line[self.write] = input[channel] + delayed * ECHO_FEEDBACK;
            delayed
        });
        self.write += 1;
        if self.write == length {
            self.write = 0;
        }
        wet
    }

    fn clear(&mut self) {
        self.lines.iter_mut().for_each(|line| line.fill(0.0));
    }
}

struct DelayLine {
    samples: Box<[f32]>,
    position: usize,
}

impl DelayLine {
    fn new(length: usize) -> Self {
        Self { samples: vec![0.0; length.max(1)].into_boxed_slice(), position: 0 }
    }

    fn exchange(&mut self, write: impl FnOnce(f32) -> f32) -> f32 {
        let delayed = self.samples[self.position];
        self.samples[self.position] = write(delayed);
        self.position += 1;
        if self.position == self.samples.len() {
            self.position = 0;
        }
        delayed
    }
}

struct Comb {
    line: DelayLine,
    feedback: f32,
    damped: f32,
}

struct ReverbChannel {
    combs: [Comb; COMB_TUNINGS.len()],
    allpasses: [DelayLine; ALLPASS_TUNINGS.len()],
}

impl ReverbChannel {
    fn new(sample_rate: f32, spread: usize) -> Self {
        let scaled = |tuning: usize| ((tuning + spread) as f32 * sample_rate / TUNING_SAMPLE_RATE).round() as usize;
        Self {
            combs: COMB_TUNINGS.map(|tuning| Comb { line: DelayLine::new(scaled(tuning)), feedback: 0.0, damped: 0.0 }),
            allpasses: ALLPASS_TUNINGS.map(|tuning| DelayLine::new(scaled(tuning))),
        }
    }

    fn process(&mut self, input: f32) -> f32 {
        let mut output = 0.0;
        for comb in &mut self.combs {
            let Comb { line, feedback, damped } = comb;
            output += line.exchange(|delayed| {
                *damped = delayed * (1.0 - COMB_DAMPING) + *damped * COMB_DAMPING;
                input + *damped * *feedback
            });
        }
        for allpass in &mut self.allpasses {
            let entering = output;
            output = allpass.exchange(|delayed| entering + delayed * ALLPASS_FEEDBACK) - entering;
        }
        output
    }
}

/// Réverbération de type Freeverb : peignes amortis en parallèle puis passe-tout en série,
/// lignes décalées entre gauche et droite pour décorréler les deux canaux.
struct Reverb {
    channels: [ReverbChannel; 2],
    sample_rate: f32,
    input_gain: f32,
}

impl Reverb {
    fn new(sample_rate: f32, decay_seconds: f32) -> Self {
        let mut reverb = Self {
            channels: [ReverbChannel::new(sample_rate, 0), ReverbChannel::new(sample_rate, STEREO_SPREAD)],
            sample_rate,
            input_gain: 0.0,
        };
        reverb.set_decay(decay_seconds);
        reverb
    }

    /// Règle chaque peigne pour que sa queue perde 60 dB en `seconds`, et compense le niveau :
    /// plus la queue est longue, plus les peignes accumulent d'énergie.
    fn set_decay(&mut self, seconds: f32) {
        let mut energy = 0.0;
        for comb in self.channels.iter_mut().flat_map(|channel| &mut channel.combs) {
            let loop_seconds = comb.line.samples.len() as f32 / self.sample_rate;
            comb.feedback = 10f32.powf(-3.0 * loop_seconds / seconds);
            energy += 1.0 / (1.0 - comb.feedback * comb.feedback);
        }
        self.input_gain = (self.channels.len() as f32 / energy).sqrt();
    }

    fn process(&mut self, input: [f32; 2]) -> [f32; 2] {
        let mono = (input[0] + input[1]) * 0.5 * self.input_gain;
        array::from_fn(|channel| self.channels[channel].process(mono))
    }

    fn clear(&mut self) {
        for channel in &mut self.channels {
            for comb in &mut channel.combs {
                comb.line.samples.fill(0.0);
                comb.damped = 0.0;
            }
            channel.allpasses.iter_mut().for_each(|allpass| allpass.samples.fill(0.0));
        }
    }
}

/// Gain d'un limiteur à anticipation : le gain nécessaire est tenu pendant la fenêtre puis moyenné sur elle,
/// de sorte qu'il est déjà atteint quand la crête sort de la ligne à retard.
struct GainRider {
    window: Box<[f32]>,
    window_sum: f64,
    position: usize,
    held: f32,
    hold_frames: usize,
    release_rate: f32,
}

impl GainRider {
    fn new(lookahead: usize, release_seconds: f32, sample_rate: f32) -> Self {
        Self {
            window: vec![1.0; lookahead].into_boxed_slice(),
            window_sum: lookahead as f64,
            position: 0,
            held: 1.0,
            hold_frames: 0,
            release_rate: 1.0 - (-1.0 / (release_seconds * sample_rate)).exp(),
        }
    }

    fn follow(&mut self, required: f32) -> f32 {
        if required <= self.held {
            self.held = required;
            self.hold_frames = self.window.len();
        } else if self.hold_frames > 0 {
            self.hold_frames -= 1;
        } else {
            self.held = (self.held + (1.0 - self.held) * self.release_rate).min(required);
        }
        self.window_sum += f64::from(self.held) - f64::from(self.window[self.position]);
        self.window[self.position] = self.held;
        self.position += 1;
        if self.position == self.window.len() {
            self.position = 0;
        }
        (self.window_sum / self.window.len() as f64) as f32
    }

    fn clear(&mut self) {
        self.window.fill(1.0);
        self.window_sum = self.window.len() as f64;
        self.held = 1.0;
        self.hold_frames = 0;
    }
}

/// Gain à appliquer au grave seul pour que `high + gain × low` tienne sous le plafond.
/// Rien n'est demandé au grave quand il ne pousse pas dans le sens de la crête.
fn bass_share(low: f32, high: f32) -> f32 {
    let sum = low + high;
    if sum.abs() <= CEILING || low == 0.0 || low.signum() != sum.signum() {
        return 1.0;
    }
    ((CEILING.copysign(sum) - high) / low).clamp(LIMITER_BASS_FLOOR, 1.0)
}

/// Passe-bas à phase linéaire : trois moyennes glissantes en cascade. Le grave sort calé sur la trame retardée
/// d'autant, si bien que trame moins grave laisse un complément exact, sans résidu de grave déphasé.
struct LinearLowpass {
    stages: [Box<[[f64; 2]]>; 3],
    sums: [[f64; 2]; 3],
    position: usize,
    delayed: Box<[[f32; 2]]>,
    delayed_position: usize,
}

impl LinearLowpass {
    fn new(sample_rate: f32, frequency: f32) -> Self {
        // Trois moyennes de N points coupent à -3 dB vers 0,26 × taux / N ; N impair garde un retard entier.
        let length = (((0.26 * sample_rate / frequency).round() as usize) | 1).max(3);
        Self {
            stages: array::from_fn(|_| vec![[0.0; 2]; length].into_boxed_slice()),
            sums: [[0.0; 2]; 3],
            position: 0,
            delayed: vec![[0.0; 2]; 3 * (length - 1) / 2].into_boxed_slice(),
            delayed_position: 0,
        }
    }

    fn latency(&self) -> usize {
        self.delayed.len()
    }

    /// Rend la trame retardée et son grave.
    fn process(&mut self, frame: [f32; 2]) -> ([f32; 2], [f32; 2]) {
        let length = self.stages[0].len() as f64;
        let mut value = frame.map(f64::from);
        for (stage, sum) in self.stages.iter_mut().zip(self.sums.iter_mut()) {
            let leaving = std::mem::replace(&mut stage[self.position], value);
            for channel in 0..2 {
                sum[channel] += value[channel] - leaving[channel];
                value[channel] = sum[channel] / length;
            }
        }
        self.position = (self.position + 1) % self.stages[0].len();
        let delayed = std::mem::replace(&mut self.delayed[self.delayed_position], frame);
        self.delayed_position = (self.delayed_position + 1) % self.delayed.len();
        (delayed, value.map(|sample| sample as f32))
    }

    fn clear(&mut self) {
        self.stages.iter_mut().for_each(|stage| stage.fill([0.0; 2]));
        self.sums = [[0.0; 2]; 3];
        self.position = 0;
        self.delayed.fill([0.0; 2]);
        self.delayed_position = 0;
    }
}

/// Limiteur en deux temps : une crête due au grave ne baisse d'abord que le grave, si bien que le reste du morceau
/// garde son niveau. Ce que le grave ne rattrape pas seul passe ensuite par le limiteur commun.
struct Limiter {
    crossover: LinearLowpass,
    bass_delayed: Box<[[[f32; 2]; 2]]>,
    bass_position: usize,
    bass: GainRider,
    whole_delayed: Box<[[f32; 2]]>,
    whole_position: usize,
    whole: GainRider,
}

impl Limiter {
    fn new(sample_rate: f32) -> Self {
        let lookahead = ((LIMITER_LOOKAHEAD_SECONDS * sample_rate).round() as usize).max(1);
        Self {
            crossover: LinearLowpass::new(sample_rate, LIMITER_BASS_HZ),
            bass_delayed: vec![[[0.0; 2]; 2]; lookahead].into_boxed_slice(),
            bass_position: 0,
            bass: GainRider::new(lookahead, LIMITER_BASS_RELEASE_SECONDS, sample_rate),
            whole_delayed: vec![[0.0; 2]; lookahead].into_boxed_slice(),
            whole_position: 0,
            whole: GainRider::new(lookahead, LIMITER_RELEASE_SECONDS, sample_rate),
        }
    }

    fn lookahead(&self) -> usize {
        self.crossover.latency() + self.bass_delayed.len() + self.whole_delayed.len()
    }

    fn process(&mut self, frame: [f32; 2]) -> [f32; 2] {
        let (frame, low) = self.crossover.process(frame);
        let bass_required = (0..2).map(|channel| bass_share(low[channel], frame[channel] - low[channel])).fold(1.0f32, f32::min);
        let bass_gain = self.bass.follow(bass_required);
        let [leaving, leaving_low] = std::mem::replace(&mut self.bass_delayed[self.bass_position], [frame, low]);
        self.bass_position = (self.bass_position + 1) % self.bass_delayed.len();
        // Gain du grave à 1 : la trame ressort à l'identique, sans arrondi.
        let tamed: [f32; 2] = array::from_fn(|channel| leaving[channel] - (1.0 - bass_gain) * leaving_low[channel]);

        let peak = tamed[0].abs().max(tamed[1].abs());
        let whole_gain = self.whole.follow(if peak > CEILING { CEILING / peak } else { 1.0 });
        let out = std::mem::replace(&mut self.whole_delayed[self.whole_position], tamed);
        self.whole_position = (self.whole_position + 1) % self.whole_delayed.len();

        // Garde-fou : une crête plus basse arrivée pendant le relâchement peut dépasser de peu.
        out.map(|sample| (sample * whole_gain).clamp(-CEILING, CEILING))
    }

    fn clear(&mut self) {
        self.crossover.clear();
        self.bass_delayed.fill([[0.0; 2]; 2]);
        self.bass_position = 0;
        self.bass.clear();
        self.whole_delayed.fill([0.0; 2]);
        self.whole_position = 0;
        self.whole.clear();
    }
}

/// Niveleur lent : le gain suit le niveau moyen sur plusieurs secondes, si bien qu'il ne touche ni aux attaques
/// ni aux nuances d'un titre, seulement à l'écart de volume d'un titre à l'autre.
struct Leveler {
    bass: f32,
    bass_coefficient: f32,
    power: f32,
    // Part de la fenêtre déjà remplie : corrige la mesure au démarrage, quand la moyenne part de zéro.
    weight: f32,
    power_coefficient: f32,
    gain_db: f32,
    gain: f32,
    fall: f32,
    rise: f32,
}

impl Leveler {
    fn new(sample_rate: f32) -> Self {
        let block_rate = sample_rate / BLOCK_FRAMES as f32;
        let per_block = |seconds: f32| 1.0 - (-1.0 / (seconds * block_rate)).exp();
        Self {
            bass: 0.0,
            bass_coefficient: 1.0 - (-std::f32::consts::TAU * LEVEL_DETECTOR_HZ / sample_rate).exp(),
            power: 0.0,
            weight: 0.0,
            power_coefficient: 1.0 - (-1.0 / (LEVEL_WINDOW_SECONDS * sample_rate)).exp(),
            gain_db: 0.0,
            gain: 1.0,
            fall: per_block(LEVEL_FALL_SECONDS),
            rise: per_block(LEVEL_RISE_SECONDS),
        }
    }

    fn process(&mut self, frame: [f64; 2]) -> [f64; 2] {
        let mono = ((frame[0] + frame[1]) * 0.5) as f32;
        self.bass += (mono - self.bass) * self.bass_coefficient;
        let heard = mono - self.bass;
        self.power += (heard * heard - self.power) * self.power_coefficient;
        self.weight += (1.0 - self.weight) * self.power_coefficient;
        let gain = f64::from(self.gain);
        frame.map(|sample| sample * gain)
    }

    fn update(&mut self, strength: f32) {
        let wanted = if strength == 0.0 {
            0.0
        } else {
            let level_db = 10.0 * (self.power / self.weight.max(f32::EPSILON)).max(1e-12).log10();
            if level_db < LEVEL_GATE_DB {
                return;
            }
            (LEVEL_TARGET_DB - level_db).clamp(-LEVEL_MAX_CUT_DB * strength, LEVEL_MAX_BOOST_DB * strength)
        };
        let rate = if wanted < self.gain_db { self.fall } else { self.rise };
        self.gain_db += (wanted - self.gain_db) * rate;
        self.gain = 10f32.powf(self.gain_db / 20.0);
    }

    fn clear(&mut self) {
        self.bass = 0.0;
        self.power = 0.0;
        self.weight = 0.0;
    }
}

struct Punch {
    low: [f32; 2],
    low_coefficient: f32,
    fast: f32,
    fast_attack: f32,
    fast_release: f32,
    slow: f32,
    slow_coefficient: f32,
    gain: f32,
    gain_coefficient: f32,
}

impl Punch {
    fn new(sample_rate: f32) -> Self {
        let one_pole = |seconds: f32| 1.0 - (-1.0 / (seconds * sample_rate)).exp();
        Self {
            low: [0.0; 2],
            low_coefficient: 1.0 - (-std::f32::consts::TAU * PUNCH_CROSSOVER_HZ / sample_rate).exp(),
            fast: 0.0,
            fast_attack: one_pole(PUNCH_FAST_ATTACK_SECONDS),
            fast_release: one_pole(PUNCH_FAST_RELEASE_SECONDS),
            slow: 0.0,
            slow_coefficient: one_pole(PUNCH_SLOW_SECONDS),
            gain: 1.0,
            gain_coefficient: one_pole(PUNCH_GAIN_SECONDS),
        }
    }

    fn process(&mut self, input: [f32; 2], amount: f32) -> [f32; 2] {
        for channel in 0..2 {
            self.low[channel] += (input[channel] - self.low[channel]) * self.low_coefficient;
        }
        let level = (self.low[0].abs() + self.low[1].abs()) * 0.5;
        let fast_rate = if level > self.fast { self.fast_attack } else { self.fast_release };
        self.fast += (level - self.fast) * fast_rate;
        self.slow += (level - self.slow) * self.slow_coefficient;
        let attack = ((self.fast - self.slow) / (self.slow + PUNCH_FLOOR)).clamp(0.0, 1.0);
        let wanted = 1.0 + amount * (PUNCH_BOOST * attack - PUNCH_SQUEEZE * (1.0 - attack));
        self.gain += (wanted - self.gain) * self.gain_coefficient;
        let extra = self.gain - 1.0;
        [0, 1].map(|channel| input[channel] + self.low[channel] * extra)
    }

    fn clear(&mut self) {
        self.low = [0.0; 2];
        self.fast = 0.0;
        self.slow = 0.0;
        self.gain = 1.0;
    }
}

struct Lofi {
    held: [f32; 2],
    phase: f32,
}

impl Lofi {
    fn new() -> Self {
        Self { held: [0.0; 2], phase: 0.0 }
    }

    fn process(&mut self, input: [f32; 2], amount: f32) -> [f32; 2] {
        let hold = 1.0 + (LOFI_HOLD_MAX - 1.0) * amount;
        self.phase += 1.0;
        if self.phase >= hold {
            self.phase -= hold;
            let bits = LOFI_BITS_CLEAN + (LOFI_BITS_CRUSHED - LOFI_BITS_CLEAN) * amount;
            let steps = 2f32.powf(bits - 1.0);
            self.held = input.map(|sample| (sample * steps).round() / steps);
        }
        self.held
    }

    fn clear(&mut self) {
        self.held = [0.0; 2];
        self.phase = 0.0;
    }
}

struct Vinyl {
    seed: u32,
    click: [f32; 2],
    click_decay: f32,
    click_chance: f32,
    hiss: [f32; 2],
    hiss_coefficient: f32,
    warmth: [f32; 2],
    warmth_coefficient: f32,
    gate: f32,
    gate_coefficient: f32,
}

impl Vinyl {
    fn new(sample_rate: f32) -> Self {
        let one_pole = |hz: f32| 1.0 - (-std::f32::consts::TAU * hz / sample_rate).exp();
        Self {
            seed: 0x9E37_79B9,
            click: [0.0; 2],
            click_decay: (-1.0 / (VINYL_CLICK_SECONDS * sample_rate)).exp(),
            click_chance: VINYL_CLICKS_PER_SECOND / sample_rate,
            hiss: [0.0; 2],
            hiss_coefficient: one_pole(VINYL_HISS_HZ),
            warmth: [0.0; 2],
            warmth_coefficient: one_pole(VINYL_WARMTH_HZ),
            gate: 0.0,
            gate_coefficient: one_pole(1.0 / VINYL_GATE_SECONDS),
        }
    }

    fn random(&mut self) -> f32 {
        self.seed ^= self.seed << 13;
        self.seed ^= self.seed >> 17;
        self.seed ^= self.seed << 5;
        self.seed as f32 / u32::MAX as f32
    }

    fn noise(&mut self) -> f32 {
        self.random() * 2.0 - 1.0
    }

    fn process(&mut self, input: [f32; 2], amount: f32, speed: f32, volume: f32) -> [f32; 2] {
        let level = input[0].abs().max(input[1].abs());
        self.gate += (((level / VINYL_GATE_LEVEL).min(1.0)) - self.gate) * self.gate_coefficient;
        if self.random() < self.click_chance * amount * speed {
            let pop = if self.random() < VINYL_POP_CHANCE { 2.5 } else { 1.0 };
            let strength = VINYL_CLICK_LEVEL * pop * (0.3 + 0.7 * self.random());
            let side = self.random();
            self.click = [strength * (0.6 + 0.4 * side), strength * (1.0 - 0.4 * side)];
        }
        let mut out = [0.0; 2];
        for channel in 0..2 {
            let crackle = self.click[channel] * self.noise();
            self.click[channel] *= self.click_decay;
            let white = self.noise();
            self.hiss[channel] += (white - self.hiss[channel]) * self.hiss_coefficient;
            self.warmth[channel] += (input[channel] - self.warmth[channel]) * self.warmth_coefficient;
            let toned = input[channel] + (self.warmth[channel] - input[channel]) * amount;
            out[channel] = toned + (crackle * amount + self.hiss[channel] * VINYL_HISS_LEVEL * amount) * self.gate * volume;
        }
        out
    }

    fn clear(&mut self) {
        self.click = [0.0; 2];
        self.hiss = [0.0; 2];
        self.warmth = [0.0; 2];
        self.gate = 0.0;
    }
}

/// Exciter : régénère des harmoniques au-dessus de la zone écrasée par la compression. Un passe-haut doux
/// isole le haut du spectre, une saturation douce (tanh) y crée des harmoniques, réinjectées à bas niveau.
/// Il embellit le son perçu, il ne récupère pas l'information jetée par l'encodage.
struct Exciter {
    lowpassed: [f32; 2],
    coefficient: f32,
}

impl Exciter {
    fn new(sample_rate: f32) -> Self {
        let coefficient = 1.0 - (-std::f32::consts::TAU * EXCITER_CROSSOVER_HZ / sample_rate).exp();
        Self { lowpassed: [0.0; 2], coefficient }
    }

    fn process(&mut self, frame: [f32; 2], amount: f32) -> [f32; 2] {
        let mix = amount * EXCITER_MAX_MIX;
        let drive = 1.0 + amount * EXCITER_DRIVE;
        array::from_fn(|channel| {
            self.lowpassed[channel] += self.coefficient * (frame[channel] - self.lowpassed[channel]);
            let high = frame[channel] - self.lowpassed[channel];
            frame[channel] + (high * drive).tanh() * mix
        })
    }

    fn clear(&mut self) {
        self.lowpassed = [0.0; 2];
    }
}

/// Énergie d'un signal pondérée comme l'oreille.
struct Loudness {
    shelf: Biquad,
    bass: [f64; 2],
    bass_coefficient: f64,
    power: f64,
    power_coefficient: f64,
}

impl Loudness {
    fn new(sample_rate: f32) -> Self {
        let mut shelf = Biquad::BYPASSED;
        shelf.tune(Shape::HighShelf, sample_rate, MATCH_SHELF_HZ, MATCH_SHELF_DB);
        Self {
            shelf,
            bass: [0.0; 2],
            bass_coefficient: 1.0 - (-TAU * f64::from(LEVEL_DETECTOR_HZ / sample_rate)).exp(),
            power: 0.0,
            power_coefficient: 1.0 - (-1.0 / f64::from(MATCH_SECONDS * sample_rate)).exp(),
        }
    }

    fn measure(&mut self, frame: [f64; 2]) {
        let weighted = self.shelf.process(frame);
        let mut energy = 0.0;
        for channel in 0..2 {
            self.bass[channel] += (weighted[channel] - self.bass[channel]) * self.bass_coefficient;
            energy += (weighted[channel] - self.bass[channel]).powi(2);
        }
        self.power += (energy - self.power) * self.power_coefficient;
    }

    fn clear(&mut self) {
        self.shelf.state = [[0.0; 2]; 2];
        self.bass = [0.0; 2];
        self.power = 0.0;
    }
}

/// Qualité du son : bas-médium dégagé, air, exciter, puis retour à la sonie d'entrée.
struct Enhancer {
    deboue: Biquad,
    air: Biquad,
    exciter: Exciter,
    before: Loudness,
    after: Loudness,
    // Gain mesuré à pleine force, gardé quand l'effet est coupé : on compare à volume égal dès son retour.
    matched: f64,
    strength: f32,
    gain: f64,
}

impl Enhancer {
    fn new(sample_rate: f32) -> Self {
        Self {
            deboue: Biquad::BYPASSED,
            air: Biquad::BYPASSED,
            exciter: Exciter::new(sample_rate),
            before: Loudness::new(sample_rate),
            after: Loudness::new(sample_rate),
            matched: 1.0,
            strength: 0.0,
            gain: 1.0,
        }
    }

    fn process(&mut self, frame: [f64; 2], amount: f32) -> [f64; 2] {
        self.before.measure(frame);
        let shaped = self.air.process(self.deboue.process(frame)).map(|sample| sample as f32);
        let enhanced = self.exciter.process(shaped, amount).map(f64::from);
        self.after.measure(enhanced);
        enhanced.map(|sample| sample * self.gain)
    }

    fn update(&mut self, sample_rate: f32, amount: &mut Smoothed) {
        if amount.advance() {
            if amount.value == 0.0 {
                self.clear();
                return;
            }
            self.air.tune(Shape::HighShelf, sample_rate, AIR_FREQUENCY_HZ, amount.value * AIR_MAX_DB);
            self.deboue.tune(Shape::Peaking { quality: DEBOUE_QUALITY }, sample_rate, DEBOUE_FREQUENCY_HZ, amount.value * DEBOUE_MAX_DB);
        }
        if amount.value == 0.0 {
            return;
        }
        if amount.value == amount.target {
            if self.strength != amount.value {
                self.strength = amount.value;
                self.before.power = 0.0;
                self.after.power = 0.0;
            } else if self.before.power > MATCH_FLOOR && self.after.power > MATCH_FLOOR {
                let wanted = (self.before.power / self.after.power).sqrt().clamp(MATCH_RANGE.0, MATCH_RANGE.1);
                self.matched += (wanted - self.matched) * MATCH_BLOCK_RATE;
            }
            self.gain = self.matched;
        } else {
            let share = if self.strength == 0.0 { 1.0 } else { f64::from(amount.value / self.strength).min(1.0) };
            self.gain = 1.0 + (self.matched - 1.0) * share;
        }
    }

    fn clear(&mut self) {
        self.air.bypass();
        self.deboue.bypass();
        self.clear_state();
    }

    /// Vide les mémoires sans couper l'effet, après un échantillon invalide.
    fn clear_state(&mut self) {
        self.air.state = [[0.0; 2]; 2];
        self.deboue.state = [[0.0; 2]; 2];
        self.exciter.clear();
        self.before.clear();
        self.after.clear();
    }
}

pub struct Processor {
    sample_rate: f32,
    target: Settings,
    block_position: usize,
    layout_count: usize,
    band_gain_db: [Smoothed; MAX_BANDS],
    band_frequency: [Smoothed; MAX_BANDS],
    bands: [Biquad; MAX_BANDS],
    bass_db: Smoothed,
    bass: Biquad,
    boost_room_db: Smoothed,
    boost_room: f64,
    lowpass_amount: Smoothed,
    lowpass: Biquad,
    enhance_amount: Smoothed,
    enhancer: Enhancer,
    pan_depth: Smoothed,
    panner: Panner,
    reverb_size: Smoothed,
    reverb_mix: Smoothed,
    reverb: Reverb,
    echo_mix: Smoothed,
    echo_delay_frames: Smoothed,
    echo: Echo,
    punch_amount: Smoothed,
    punch: Punch,
    lofi_amount: Smoothed,
    lofi: Lofi,
    width: Smoothed,
    mono: Smoothed,
    balance: Smoothed,
    vinyl_amount: Smoothed,
    vinyl: Vinyl,
    leveler: Leveler,
    limiter: Limiter,
    // Un effet dosé à zéro n'est pas calculé ; ses lignes à retard sont vidées une fois en s'arrêtant.
    reverb_live: bool,
    echo_live: bool,
}

impl Processor {
    pub fn new(sample_rate: f32) -> Self {
        let neutral = Settings::from(&crate::params::Params::default());
        let block_rate = sample_rate / BLOCK_FRAMES as f32;
        let per_block = |value| Smoothed::new(value, SMOOTHING_SECONDS, block_rate);
        let per_frame = |value| Smoothed::new(value, SMOOTHING_SECONDS, sample_rate);
        Self {
            sample_rate,
            target: neutral,
            block_position: 0,
            layout_count: 0,
            band_gain_db: [per_block(0.0); MAX_BANDS],
            band_frequency: array::from_fn(|index| per_block(neutral.bands[index].frequency)),
            bands: [Biquad::BYPASSED; MAX_BANDS],
            bass_db: per_block(0.0),
            boost_room_db: per_block(0.0),
            boost_room: 1.0,
            bass: Biquad::BYPASSED,
            lowpass_amount: per_block(0.0),
            lowpass: Biquad::BYPASSED,
            enhance_amount: per_block(0.0),
            enhancer: Enhancer::new(sample_rate),
            pan_depth: per_block(0.0),
            panner: Panner::new(),
            reverb_size: per_block(neutral.reverb_size),
            reverb_mix: per_frame(0.0),
            reverb: Reverb::new(sample_rate, neutral.reverb_size),
            echo_mix: per_frame(0.0),
            echo_delay_frames: Smoothed::new(neutral.echo_time * sample_rate, DELAY_SMOOTHING_SECONDS, sample_rate),
            echo: Echo::new(sample_rate),
            punch_amount: per_block(0.0),
            punch: Punch::new(sample_rate),
            lofi_amount: per_block(0.0),
            lofi: Lofi::new(),
            width: per_block(0.0),
            mono: per_block(0.0),
            balance: per_block(0.0),
            vinyl_amount: per_block(0.0),
            vinyl: Vinyl::new(sample_rate),
            leveler: Leveler::new(sample_rate),
            limiter: Limiter::new(sample_rate),
            reverb_live: false,
            echo_live: false,
        }
    }

    pub fn latency_frames(&self) -> usize {
        self.limiter.lookahead()
    }

    pub fn set_settings(&mut self, settings: Settings) {
        self.target = settings;
        self.bass_db.target = settings.bass_db;
        self.lowpass_amount.target = settings.lowpass;
        self.enhance_amount.target = settings.enhance;
        self.vinyl_amount.target = settings.vinyl;
        self.punch_amount.target = settings.punch;
        self.lofi_amount.target = settings.lofi;
        self.width.target = settings.width;
        self.mono.target = settings.mono;
        self.balance.target = settings.balance;
        self.pan_depth.target = settings.pan8d;
        self.reverb_size.target = settings.reverb_size;
        self.reverb_mix.target = settings.reverb;
        self.echo_mix.target = settings.echo;
        self.echo_delay_frames.target = settings.echo_time * self.sample_rate;
    }

    pub fn process(&mut self, left: f32, right: f32) -> (f32, f32) {
        if self.block_position == 0 {
            self.update_block();
        }
        self.block_position = (self.block_position + 1) % BLOCK_FRAMES;

        let room = self.boost_room;
        let mut frame = self.leveler.process([left, right].map(|sample| {
            if sample.is_finite() { f64::from(sample.clamp(-INPUT_LIMIT, INPUT_LIMIT)) } else { 0.0 }
        })).map(|sample| sample * room);
        for band in &mut self.bands[..self.layout_count] {
            frame = band.process(frame);
        }
        frame = self.lowpass.process(self.bass.process(frame));
        if self.enhance_amount.value != 0.0 {
            frame = self.enhancer.process(frame, self.enhance_amount.value);
        }
        let mut shaped = [frame[0] as f32, frame[1] as f32];
        if self.punch_amount.value != 0.0 {
            shaped = self.punch.process(shaped, self.punch_amount.value);
        }
        if self.lofi_amount.value != 0.0 {
            shaped = self.lofi.process(shaped, self.lofi_amount.value);
        }
        let [left, right] = shaped;
        let (left, right) = self.panner.process(left, right);

        self.reverb_mix.advance();
        self.echo_mix.advance();
        self.echo_delay_frames.advance();
        let echo = if self.echo_mix.value == 0.0 && self.echo_mix.target == 0.0 {
            if self.echo_live {
                self.echo_live = false;
                self.echo.clear();
            }
            [0.0; 2]
        } else {
            self.echo_live = true;
            self.echo.process([left, right], self.echo_delay_frames.value)
        };
        let reverb = if self.reverb_mix.value == 0.0 && self.reverb_mix.target == 0.0 {
            if self.reverb_live {
                self.reverb_live = false;
                self.reverb.clear();
            }
            [0.0; 2]
        } else {
            self.reverb_live = true;
            self.reverb.process([left, right])
        };
        let dry_gain = 1.0 - DRY_LOSS_WITH_REVERB * self.reverb_mix.value;
        let mixed = array::from_fn(|channel| {
            [left, right][channel] * dry_gain + reverb[channel] * self.reverb_mix.value + echo[channel] * self.echo_mix.value
        });

        let mixed: [f32; 2] = if self.width.value == 0.0 {
            mixed
        } else {
            let mid = (mixed[0] + mixed[1]) * 0.5;
            let side = (mixed[0] - mixed[1]) * 0.5 * (1.0 + self.width.value);
            [mid + side, mid - side]
        };
        let mixed = if self.vinyl_amount.value == 0.0 { mixed } else { self.vinyl.process(mixed, self.vinyl_amount.value, self.target.vinyl_speed, self.target.vinyl_volume) };
        let mixed = self.place(mixed);
        let [left, right] = self.limiter.process(mixed);
        if left.is_finite() && right.is_finite() {
            (left, right)
        } else {
            self.clear();
            (0.0, 0.0)
        }
    }

    /// Mono puis balance, après tout le reste : les craquements du vinyle suivent eux aussi.
    fn place(&self, [left, right]: [f32; 2]) -> [f32; 2] {
        let mono = self.mono.value;
        let balance = self.balance.value;
        if mono == 0.0 && balance == 0.0 {
            return [left, right];
        }
        let mid = (left + right) * 0.5;
        let (left, right) = (left + (mid - left) * mono, right + (mid - right) * mono);
        [left * (1.0 - balance).min(1.0), right * (1.0 + balance).min(1.0)]
    }

    fn update_block(&mut self) {
        self.leveler.update(self.target.normalize);
        self.update_equalizer();
        self.boost_room_db.target = self.wanted_boost_room();
        self.boost_room_db.advance();
        self.boost_room = 10f64.powf(-f64::from(self.boost_room_db.value) / 20.0);
        if self.bass_db.advance() {
            if self.bass_db.value == 0.0 {
                self.bass.bypass();
            } else {
                self.bass.tune(Shape::LowShelf, self.sample_rate, BASS_FREQUENCY_HZ, self.bass_db.value);
            }
        }
        if self.lowpass_amount.advance() {
            if self.lowpass_amount.value == 0.0 {
                self.lowpass.bypass();
            } else {
                let cutoff = LOWPASS_OPEN_HZ * (LOWPASS_CLOSED_HZ / LOWPASS_OPEN_HZ).powf(self.lowpass_amount.value);
                self.lowpass.tune(Shape::LowPass, self.sample_rate, cutoff, 0.0);
            }
        }
        self.enhancer.update(self.sample_rate, &mut self.enhance_amount);
        if self.reverb_size.advance() {
            self.reverb.set_decay(self.reverb_size.value);
        }
        if self.lofi_amount.advance() && self.lofi_amount.value == 0.0 {
            self.lofi.clear();
        }
        self.width.advance();
        self.mono.advance();
        self.balance.advance();
        if self.punch_amount.advance() && self.punch_amount.value == 0.0 {
            self.punch.clear();
        }
        if self.vinyl_amount.advance() && self.vinyl_amount.value == 0.0 {
            self.vinyl.clear();
        }
        self.pan_depth.advance();
        self.panner.retarget(self.pan_depth.value, self.target.pan8d_period, BLOCK_FRAMES as f32 / self.sample_rate);
    }

    /// Plus forte hausse demandée par les graves et l'égaliseur, comptée une fois pour toutes avant les effets.
    fn wanted_boost_room(&self) -> f32 {
        let count = self.target.band_count.min(self.target.bands.len());
        let equalizer = self.target.bands[..count].iter().map(|band| band.gain_db).fold(0.0, f32::max);
        (self.target.bass_db.max(0.0) + equalizer - BOOST_ALLOWANCE_DB).clamp(0.0, BOOST_ROOM_MAX_DB)
    }

    /// Le nombre de bandes fixe la forme de chaque filtre (étagère ou cloche) : pour en changer
    /// sans clic, tous les gains reviennent d'abord à 0 dB, où la forme n'a plus d'effet.
    fn update_equalizer(&mut self) {
        let wanted_count = self.target.band_count;
        if self.layout_count != wanted_count && self.band_gain_db.iter().all(|gain| gain.value == 0.0) {
            self.layout_count = wanted_count;
        }
        let layout_changing = self.layout_count != wanted_count;

        for index in 0..MAX_BANDS {
            let wanted = self.target.bands[index];
            let gain = &mut self.band_gain_db[index];
            let frequency = &mut self.band_frequency[index];
            gain.target = if layout_changing || index >= wanted_count { 0.0 } else { wanted.gain_db };
            if gain.value == 0.0 {
                frequency.snap(wanted.frequency);
            } else {
                frequency.target = wanted.frequency;
            }
            if gain.advance() | frequency.advance() {
                if gain.value == 0.0 {
                    self.bands[index].bypass();
                } else {
                    let shape = band_shape(index, self.layout_count);
                    self.bands[index].tune(shape, self.sample_rate, frequency.value, gain.value);
                }
            }
        }
    }

    fn clear(&mut self) {
        self.bands.iter_mut().chain([&mut self.bass, &mut self.lowpass]).for_each(|filter| filter.state = [[0.0; 2]; 2]);
        self.enhancer.clear_state();
        self.echo.clear();
        self.reverb.clear();
        self.limiter.clear();
        self.leveler.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::params::{Band, Params};

    const SAMPLE_RATE: f32 = 48_000.0;

    fn processor(params: &Params) -> Processor {
        let mut processor = Processor::new(SAMPLE_RATE);
        processor.set_settings(Settings::from(params));
        processor
    }

    fn sine(frequency: f32, amplitude: f32, frame: usize) -> f32 {
        amplitude * (std::f32::consts::TAU * frequency * frame as f32 / SAMPLE_RATE).sin()
    }

    fn noise(seed: &mut u32) -> f32 {
        *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (*seed >> 8) as f32 / (1 << 23) as f32 - 1.0
    }

    fn gain_db(processor: &mut Processor, frequency: f32) -> f32 {
        let amplitude = 0.02;
        let total = SAMPLE_RATE as usize * 2;
        let (mut input_energy, mut output_energy) = (0.0f64, 0.0f64);
        for frame in 0..total {
            let input = sine(frequency, amplitude, frame);
            let (left, _) = processor.process(input, input);
            if frame >= total / 2 {
                input_energy += f64::from(input * input);
                output_energy += f64::from(left * left);
            }
        }
        (10.0 * (output_energy / input_energy).log10()) as f32
    }

    #[test]
    fn low_shelf_boosts_bass_and_leaves_treble() {
        let params = Params { bass_db: 12.0, ..Params::default() };

        let at_50_hz = gain_db(&mut processor(&params), 50.0);
        let at_5_khz = gain_db(&mut processor(&params), 5_000.0);

        let room = 12.0 - BOOST_ALLOWANCE_DB;
        assert!((10.0..=12.2).contains(&(at_50_hz - at_5_khz)), "écart 50 Hz / 5 kHz : {} dB", at_50_hz - at_5_khz);
        assert!((at_5_khz + room).abs() < 0.2, "gain à 5 kHz : {at_5_khz} dB, place réservée {room} dB");
    }

    #[test]
    fn equalizer_bands_shape_the_spectrum() {
        let bands = vec![
            Band { frequency: 80.0, gain_db: -9.0 },
            Band { frequency: 1_000.0, gain_db: 6.0 },
            Band { frequency: 10_000.0, gain_db: 9.0 },
        ];
        let params = Params { bands, ..Params::default() };

        let at_30_hz = gain_db(&mut processor(&params), 30.0);
        let at_1_khz = gain_db(&mut processor(&params), 1_000.0);
        let at_18_khz = gain_db(&mut processor(&params), 18_000.0);

        let room = 9.0 - BOOST_ALLOWANCE_DB;
        let (at_30_hz, at_1_khz, at_18_khz) = (at_30_hz + room, at_1_khz + room, at_18_khz + room);
        assert!((-9.5..=-7.0).contains(&at_30_hz), "gain à 30 Hz : {at_30_hz} dB");
        assert!((5.0..=7.0).contains(&at_1_khz), "gain à 1 kHz : {at_1_khz} dB");
        assert!((7.0..=9.5).contains(&at_18_khz), "gain à 18 kHz : {at_18_khz} dB");
    }

    #[test]
    fn lowpass_closes_the_treble() {
        let params = Params { lowpass: 1.0, ..Params::default() };

        let at_100_hz = gain_db(&mut processor(&params), 100.0);
        let at_5_khz = gain_db(&mut processor(&params), 5_000.0);

        assert!(at_100_hz.abs() < 0.5, "gain à 100 Hz : {at_100_hz} dB");
        assert!(at_5_khz < -40.0, "gain à 5 kHz : {at_5_khz} dB");
    }

    #[test]
    fn normalize_brings_quiet_and_loud_tracks_closer() {
        let tone = |amplitude: f32| move |index: usize| amplitude * (index as f32 * std::f32::consts::TAU * 1_000.0 / SAMPLE_RATE).sin();
        let settled_peak = |normalize: f32, amplitude: f32| {
            let mut processor = processor(&Params { normalize, ..Params::default() });
            let signal = tone(amplitude);
            let frames = (SAMPLE_RATE * 40.0) as usize;
            (0..frames).map(|index| processor.process(signal(index), signal(index)).0.abs()).skip(frames - 4_800).fold(0.0, f32::max)
        };
        let spread = |normalize: f32| settled_peak(normalize, 0.5) / settled_peak(normalize, 0.05);
        assert!((spread(0.0) - 10.0).abs() < 0.2, "sans normalisation : {}", spread(0.0));
        assert!(spread(1.0) < 3.0, "normalisé : {}", spread(1.0));
        assert!(spread(0.66) < spread(0.33), "le réglage fort rattrape plus");
    }

    #[test]
    fn normalize_leaves_silence_silent() {
        let mut processor = processor(&Params { normalize: 1.0, ..Params::default() });
        let peak = (0..(SAMPLE_RATE * 10.0) as usize).map(|_| processor.process(1e-5, 1e-5).0.abs()).fold(0.0, f32::max);
        assert!(peak < 2e-5, "silence remonté : {peak}");
    }

    #[test]
    fn lofi_crushes_to_few_levels() {
        let mut crushed = processor(&Params { lofi: 1.0, ..Params::default() });
        let ramp = |index: usize| (index % 4_800) as f32 / 4_800.0 * 0.5;
        let mut levels: Vec<i32> = (0..48_000).map(|index| (crushed.process(ramp(index), ramp(index)).0 * 10_000.0).round() as i32).skip(24_000).collect();
        levels.sort_unstable();
        levels.dedup();
        assert!(levels.len() < 40, "{} niveaux", levels.len());
    }

    #[test]
    fn mono_and_balance_place_the_sound() {
        let settle = |params: &Params| {
            let mut processor = processor(params);
            let mut last = (0.0, 0.0);
            for frame in 0..SAMPLE_RATE as usize {
                last = processor.process(sine(440.0, 0.5, frame), 0.0);
            }
            last
        };
        let (left, right) = settle(&Params { mono: 1.0, ..Params::default() });
        assert!((left - right).abs() < 1e-4, "mono : {left} / {right}");
        let (left, right) = settle(&Params { mono: 1.0, balance: -1.0, ..Params::default() });
        assert!(right.abs() < 1e-6 && left.abs() > 0.0, "balance à gauche : {left} / {right}");
    }

    #[test]
    fn width_goes_from_mono_to_wide() {
        let tone = |index: usize| 0.2 * (index as f32 * std::f32::consts::TAU * 500.0 / 48_000.0).sin();
        let side_level = |width: f32| {
            let mut processor = processor(&Params { width, ..Params::default() });
            (0..48_000).map(|index| {
                let (left, right) = processor.process(tone(index), 0.0);
                (left - right).abs()
            }).skip(24_000).fold(0.0, f32::max)
        };
        assert!(side_level(-1.0) < 1e-3);
        assert!(side_level(1.0) > side_level(0.0) * 1.8);
    }

    #[test]
    fn punch_lifts_the_kick_attack() {
        // Un kick : un 55 Hz qui s'éteint vite, tous les 0,5 s.
        let kick = |index: usize| {
            let time = (index % 24_000) as f32 / 48_000.0;
            0.3 * (std::f32::consts::TAU * 55.0 * time).sin() * (-time * 18.0).exp()
        };
        let peak_of_attacks = |processor: &mut Processor| {
            let output: Vec<f32> = (0..96_000).map(|index| processor.process(kick(index), kick(index)).0).collect();
            (48_000..48_000 + 2_400).map(|index| output[index].abs()).fold(0.0, f32::max)
        };
        let plain = peak_of_attacks(&mut processor(&Params::default()));
        let punchy = peak_of_attacks(&mut processor(&Params { punch: 1.0, ..Params::default() }));
        assert!(punchy > plain * 1.2, "attaque : {plain} → {punchy}");
    }

    #[test]
    fn vinyl_stays_quiet_on_silence_and_crackles_on_music() {
        let params = Params { vinyl: 1.0, ..Params::default() };
        let mut silent = processor(&params);
        let quiet = (0..48_000).map(|_| silent.process(0.0, 0.0).0.abs()).fold(0.0, f32::max);
        assert_eq!(quiet, 0.0);

        let mut playing = processor(&params);
        let mut plain = processor(&Params::default());
        let tone = |index: usize| 0.2 * (index as f32 * 0.05).sin();
        let difference = (0..48_000).map(|index| (playing.process(tone(index), tone(index)).0 - plain.process(tone(index), tone(index)).0).abs()).fold(0.0, f32::max);
        assert!(difference > 0.01, "écart maximal : {difference}");
    }

    #[test]
    fn neutral_settings_only_delay_the_signal() {
        let mut processor = processor(&Params::default());
        let latency = processor.latency_frames();
        let mut seed = 7;
        let input: Vec<(f32, f32)> = (0..20_000).map(|_| (noise(&mut seed), noise(&mut seed))).collect();

        let output: Vec<(f32, f32)> = input.iter().map(|&(left, right)| processor.process(left, right)).collect();

        assert_eq!(&output[latency..], &input[..input.len() - latency]);
    }

    #[test]
    fn extreme_settings_never_produce_nan_or_overshoot() {
        let bands = (0..MAX_BANDS).map(|index| Band { frequency: 30.0 * 1.8f32.powi(index as i32), gain_db: 12.0 }).collect();
        let params = Params {
            bass_db: 15.0,
            reverb: 1.0,
            reverb_size: 6.0,
            echo: 1.0,
            echo_time: 0.08,
            pan8d: 1.0,
            pan8d_period: 3.0,
            lowpass: 0.3,
            punch: 1.0,
            karaoke: 1.0,
            lofi: 1.0,
            width: 1.0,
            vinyl: 1.0,
            vinyl_speed: 4.0,
            vinyl_volume: 1.0,
            normalize: 1.0,
            mono: 1.0,
            balance: 0.5,
            bands,
            ..Params::default()
        };
        let mut processor = processor(&params);
        let mut seed = 99;

        for frame in 0..SAMPLE_RATE as usize * 4 {
            let hostile = match frame % 5_000 {
                0 => f32::NAN,
                1 => f32::INFINITY,
                2 => -1e30,
                _ => 4.0 * noise(&mut seed),
            };
            let (left, right) = processor.process(hostile, 4.0 * noise(&mut seed));
            assert!(left.is_finite() && right.is_finite(), "échantillon non fini à la trame {frame}");
            assert!(left.abs() <= CEILING && right.abs() <= CEILING, "crête dépassée à la trame {frame}");
        }
    }

    #[test]
    fn boosted_bass_stays_louder_than_the_rest() {
        let rate = 48_000.0;
        let mut boosted = processor(&Params { bass_db: 12.0, normalize: 0.0, ..Params::default() });
        let (mut low, mut mid, mut low_ref, mut mid_ref) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
        let mut neutral = processor(&Params { normalize: 0.0, ..Params::default() });
        for frame in 0..(rate as usize * 2) {
            let time = frame as f32 / rate;
            let bass = 0.2 * (std::f32::consts::TAU * 50.0 * time).sin();
            let voice = 0.2 * (std::f32::consts::TAU * 1_000.0 * time).sin();
            let (left, _) = boosted.process(bass + voice, bass + voice);
            let (reference, _) = neutral.process(bass + voice, bass + voice);
            assert!(left.abs() < CEILING, "le limiteur a dû intervenir à la trame {frame}");
            if frame > rate as usize {
                let phase_low = (std::f32::consts::TAU * 50.0 * time).sin();
                let phase_mid = (std::f32::consts::TAU * 1_000.0 * time).sin();
                low += f64::from(left * phase_low);
                mid += f64::from(left * phase_mid);
                low_ref += f64::from(reference * phase_low);
                mid_ref += f64::from(reference * phase_mid);
            }
        }
        let gap_db = 20.0 * ((low / mid).abs() / (low_ref / mid_ref).abs()).log10();
        assert!(gap_db > 10.0, "les graves ne passent que {gap_db:.1} dB au-dessus du reste");
    }

    #[test]
    fn limiter_holds_the_peak_without_crushing_the_level() {
        let mut processor = processor(&Params { bass_db: 15.0, ..Params::default() });
        let total = SAMPLE_RATE as usize * 2;
        let mut late_peak = 0.0f32;
        let (mut flat_run, mut longest_flat_run) = (0, 0);

        for frame in 0..total {
            let input = sine(60.0, 1.0, frame);
            let (left, right) = processor.process(input, input);
            assert!(left.abs() <= CEILING && right.abs() <= CEILING, "crête dépassée à la trame {frame}");
            if frame >= total / 2 {
                late_peak = late_peak.max(left.abs());
                flat_run = if left.abs() >= CEILING { flat_run + 1 } else { 0 };
                longest_flat_run = longest_flat_run.max(flat_run);
            }
        }

        assert!(late_peak > 0.9, "niveau écrasé : crête {late_peak}");
        assert!(longest_flat_run <= 2, "sommets aplatis sur {longest_flat_run} trames : le gain doit baisser avant la crête");
    }

    #[test]
    fn loud_bass_does_not_duck_the_rest() {
        const VOICE_HZ: f32 = 1_000.0;
        let voice_level = |bass: f32| {
            let mut processor = processor(&Params { bass_db: 12.0, ..Params::default() });
            let total = SAMPLE_RATE as usize * 4;
            let (mut in_phase, mut quadrature, mut counted) = (0.0f64, 0.0f64, 0usize);
            for frame in 0..total {
                let input = sine(50.0, bass, frame) + sine(VOICE_HZ, 0.3, frame);
                let (left, _) = processor.process(input, input);
                assert!(left.abs() <= CEILING, "crête dépassée à la trame {frame}");
                if frame >= total * 3 / 4 {
                    let phase = std::f64::consts::TAU * f64::from(VOICE_HZ) * frame as f64 / f64::from(SAMPLE_RATE);
                    in_phase += f64::from(left) * phase.sin();
                    quadrature += f64::from(left) * phase.cos();
                    counted += 1;
                }
            }
            (2.0 * (in_phase * in_phase + quadrature * quadrature).sqrt() / counted as f64) as f32
        };
        let alone = voice_level(0.0);
        let with_bass = voice_level(0.9);
        assert!(with_bass > alone * 0.9, "le médium baisse avec le grave : {with_bass} contre {alone} seul");
    }

    /// Niveau de sortie et part d'aigus d'un même bruit, avec ou sans qualité du son.
    fn heard(params: &Params) -> (f64, f64) {
        let mut processor = processor(params);
        let mut seed = 7;
        let (mut loudness, mut treble) = (Loudness::new(SAMPLE_RATE), 0.0f64);
        let (mut pink, mut low) = (0.0f32, 0.0f32);
        let frames = SAMPLE_RATE as usize * 6;
        for frame in 0..frames {
            pink += (noise(&mut seed) - pink) * 0.2;
            let input = pink * 0.2 + sine(60.0, 0.1, frame);
            let (left, right) = processor.process(input, input);
            if frame >= frames / 2 {
                loudness.measure([f64::from(left), f64::from(right)]);
                low += (left - low) * 0.6;
                treble += f64::from(left - low).powi(2);
            }
        }
        (10.0 * loudness.power.log10(), 10.0 * treble.log10())
    }

    #[test]
    fn enhance_opens_the_treble_at_the_same_loudness() {
        for bass_db in [0.0, 6.0, 12.0] {
            let plain = heard(&Params { bass_db, ..Params::default() });
            for enhance in [0.5, 1.0] {
                let enhanced = heard(&Params { bass_db, enhance, ..Params::default() });
                let (level, treble) = (enhanced.0 - plain.0, enhanced.1 - plain.1);
                println!("graves +{bass_db} dB, qualité {enhance} : volume {level:+.2} dB, aigus {treble:+.2} dB");
                assert!(level.abs() < 0.3, "volume changé de {level} dB (graves {bass_db}, qualité {enhance})");
                assert!(treble > 0.5, "aigus : {treble} dB");
            }
        }
    }

    #[test]
    fn enhance_survives_a_quick_comparison() {
        let (on, off) = (Params { enhance: 1.0, ..Params::default() }, Params::default());
        let mut processor = processor(&on);
        let (mut previous, mut settled, mut switching) = (0.0f32, 0.0f32, 0.0f32);
        for frame in 0..SAMPLE_RATE as usize * 6 {
            if frame >= SAMPLE_RATE as usize * 4 && frame % 12_000 == 0 {
                let held = (frame / 12_000) % 2 == 0;
                processor.set_settings(Settings::from(if held { &off } else { &on }));
            }
            let input = sine(440.0, 0.3, frame);
            let (left, _) = processor.process(input, input);
            let step = (left - previous).abs();
            previous = left;
            if frame >= SAMPLE_RATE as usize * 4 {
                switching = switching.max(step);
            } else if frame >= SAMPLE_RATE as usize * 2 {
                settled = settled.max(step);
            }
        }
        assert!(switching <= settled * 1.25, "saut de {switching}, pente naturelle {settled}");
    }

    #[test]
    fn parameter_changes_do_not_click() {
        const PUSH_FRAME: usize = 24_000;
        const RELEASE_FRAME: usize = 60_000;
        const TRANSITION_FRAMES: usize = 9_600;
        let mut processor = processor(&Params::default());
        let pushed = Params {
            bass_db: 15.0,
            reverb: 0.8,
            echo: 0.6,
            lowpass: 0.7,
            bands: vec![Band { frequency: 200.0, gain_db: 12.0 }, Band { frequency: 3_000.0, gain_db: -12.0 }],
            ..Params::default()
        };
        let mut previous = 0.0f32;
        let (mut settled_step, mut transition_step) = (0.0f32, 0.0f32);

        for frame in 0..SAMPLE_RATE as usize * 2 {
            match frame {
                PUSH_FRAME => processor.set_settings(Settings::from(&pushed)),
                RELEASE_FRAME => processor.set_settings(Settings::from(&Params::default())),
                _ => {}
            }
            let input = sine(100.0, 0.01, frame);
            let (left, _) = processor.process(input, input);
            let step = (left - previous).abs();
            previous = left;
            let since_change = frame.checked_sub(RELEASE_FRAME).or(frame.checked_sub(PUSH_FRAME));
            match since_change {
                Some(frames) if frames < TRANSITION_FRAMES => transition_step = transition_step.max(step),
                Some(_) if frame < RELEASE_FRAME => settled_step = settled_step.max(step),
                _ => {}
            }
        }

        assert!(
            transition_step <= settled_step * 1.25,
            "saut de {transition_step} pendant une transition, pente naturelle {settled_step}"
        );
    }

    #[test]
    fn full_pan_depth_sweeps_between_both_sides() {
        let mut processor = processor(&Params { pan8d: 1.0, pan8d_period: 3.0, ..Params::default() });
        let window = SAMPLE_RATE as usize / 10;
        let (mut most_left, mut most_right) = (0.0f32, 0.0f32);

        for start in (0..SAMPLE_RATE as usize * 3).step_by(window) {
            let (mut left_energy, mut right_energy) = (0.0f32, 0.0f32);
            for frame in start..start + window {
                let input = sine(440.0, 0.1, frame);
                let (left, right) = processor.process(input, input);
                left_energy += left * left;
                right_energy += right * right;
            }
            let balance = (right_energy - left_energy) / (right_energy + left_energy);
            most_left = most_left.min(balance);
            most_right = most_right.max(balance);
        }

        assert!(most_left < -0.95 && most_right > 0.95, "balayage de {most_left} à {most_right}");
    }
}
