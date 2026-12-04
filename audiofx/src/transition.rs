//! Enchaînements du Mix. Le lecteur ne sort qu'un titre à la fois : avant la fin, il joue le titre sortant
//! en accéléré, le moteur le ramène à sa vitesse et met l'avance de côté. Quand le lecteur passe au titre
//! suivant, cette réserve finit de se jouer normalement par-dessus. Elle ne vit qu'en mémoire vive,
//! pour quelques secondes, et rien n'est écrit sur disque.

use std::f32::consts::{FRAC_PI_2, TAU};

const RESERVE_SECONDS: f32 = 16.0;
const FACTOR_RANGE: (f32, f32) = (1.1, 2.0);
const BEAT_RANGE: (f32, f32) = (0.3, 1.0);
const DEFAULT_BEAT_SECONDS: f32 = 0.5;
/// Fenêtre du fondu pendant laquelle les graves passent d'un titre à l'autre : deux basses ensemble font de la bouillie.
const BASS_SWAP_SPAN: (f32, f32) = (0.35, 0.65);
const BASS_SWAP_HZ: (f32, f32) = (20.0, 450.0);
const RISE_HZ: (f32, f32) = (30.0, 5_000.0);
const SINK_HZ: (f32, f32) = (16_000.0, 200.0);
const BRAKE_SECONDS: f32 = 1.1;
const ECHO_START: f32 = 0.45;
const ECHO_FEEDBACK: f32 = 0.55;
const RAMP_SECONDS: f32 = 0.02;

const TEMPO_HOP_SECONDS: f32 = 0.005;
const TEMPO_WINDOW_SECONDS: f32 = 8.0;
const TEMPO_INTERVAL_SECONDS: f32 = 2.0;
const TEMPO_LOWPASS_HZ: f32 = 200.0;
const TEMPO_BPM_RANGE: (f32, f32) = (70.0, 180.0);
const TEMPO_SILENCE: f32 = 1e-9;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransitionKind {
    /// Fondu croisé, les graves changent de titre au milieu.
    Blend,
    /// Le titre sortant perd ses graves et s'éloigne dans les aigus.
    Rise,
    /// Le titre sortant s'étouffe, comme derrière une porte.
    Sink,
    /// Le titre sortant s'arrête sur un écho qui s'éteint.
    Echo,
    /// Arrêt de platine, puis le titre entrant arrive d'un coup : pour deux tempos trop éloignés.
    Brake,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Transition {
    /// Le lecteur joue désormais `factor` fois trop vite : le moteur compense et met l'avance de côté.
    Preroll { factor: f32 },
    /// Le lecteur va changer de titre : ce qu'il sort n'est plus écouté, la réserve continue seule.
    Seal,
    /// Le titre entrant est là : il entre sous la fin de la réserve.
    Cross { kind: TransitionKind, beat_seconds: Option<f32> },
    /// Retour immédiat au direct (pause, saut, recherche dans le titre).
    Cancel,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Tempo {
    pub bpm: f32,
    /// Netteté de la pulsation, de 0 (aucune) à 1 (parfaitement régulière).
    pub confidence: f32,
}

fn one_pole(frequency: f32, sample_rate: f32) -> f32 {
    1.0 - (-TAU * frequency / sample_rate).exp()
}

fn sweep((from, to): (f32, f32), progress: f32) -> f32 {
    from * (to / from).powf(progress.clamp(0.0, 1.0))
}

fn span((from, to): (f32, f32), progress: f32) -> f32 {
    ((progress - from) / (to - from)).clamp(0.0, 1.0)
}

#[derive(Default)]
struct Filter {
    low: [f32; 2],
}

impl Filter {
    fn lowpass(&mut self, input: [f32; 2], coefficient: f32) -> [f32; 2] {
        for (state, sample) in self.low.iter_mut().zip(input) {
            *state += coefficient * (sample - *state);
        }
        self.low
    }

    fn highpass(&mut self, input: [f32; 2], coefficient: f32) -> [f32; 2] {
        let low = self.lowpass(input, coefficient);
        [input[0] - low[0], input[1] - low[1]]
    }
}

struct Cross {
    kind: TransitionKind,
    total: f32,
    elapsed: f32,
    beat: usize,
    outgoing: Filter,
    incoming: Filter,
}

enum Stage {
    Live,
    Ahead,
    Sealed,
    Cross(Cross),
}

pub struct Deck {
    sample_rate: f32,
    reserve: Vec<[f32; 2]>,
    written: usize,
    read: f64,
    step: f64,
    stage: Stage,
    echo: Vec<[f32; 2]>,
    echo_head: usize,
    tempo: TempoTracker,
    tracking: bool,
}

impl Deck {
    pub fn new(sample_rate: f32) -> Self {
        let frames = |seconds: f32| ((seconds * sample_rate) as usize).max(4);
        Self {
            sample_rate,
            reserve: vec![[0.0; 2]; frames(RESERVE_SECONDS)],
            written: 0,
            read: 0.0,
            step: 1.0,
            stage: Stage::Live,
            echo: vec![[0.0; 2]; frames(BEAT_RANGE.1)],
            echo_head: 0,
            tempo: TempoTracker::new(sample_rate),
            tracking: true,
        }
    }

    pub fn start(&mut self, request: Transition) {
        match request {
            Transition::Preroll { factor } => {
                if matches!(self.stage, Stage::Live) && factor.is_finite() {
                    self.written = 0;
                    self.read = 0.0;
                    self.step = 1.0 / f64::from(factor.clamp(FACTOR_RANGE.0, FACTOR_RANGE.1));
                    self.stage = Stage::Ahead;
                }
            }
            Transition::Seal => {
                if matches!(self.stage, Stage::Ahead) {
                    self.stage = Stage::Sealed;
                }
            }
            Transition::Cross { kind, beat_seconds } => {
                if matches!(self.stage, Stage::Ahead | Stage::Sealed) {
                    self.cross(kind, beat_seconds);
                }
            }
            Transition::Cancel => self.stage = Stage::Live,
        }
    }

    fn cross(&mut self, kind: TransitionKind, beat_seconds: Option<f32>) {
        let left = ((self.written as f64 - self.read) / self.step) as f32;
        let beat_seconds = beat_seconds.filter(|beat| beat.is_finite()).unwrap_or(DEFAULT_BEAT_SECONDS).clamp(BEAT_RANGE.0, BEAT_RANGE.1);
        let total = if kind == TransitionKind::Brake { left.min(BRAKE_SECONDS * self.sample_rate) } else { left };
        if total < 1.0 {
            self.stage = Stage::Live;
            return;
        }
        self.echo.fill([0.0; 2]);
        self.stage = Stage::Cross(Cross {
            kind,
            total,
            elapsed: 0.0,
            beat: ((beat_seconds * self.sample_rate) as usize).clamp(1, self.echo.len()),
            outgoing: Filter::default(),
            incoming: Filter::default(),
        });
    }

    pub fn tempo(&self) -> Option<Tempo> {
        self.tempo.latest
    }

    pub fn is_live(&self) -> bool {
        matches!(self.stage, Stage::Live)
    }

    /// Le tempo ne sert qu'aux enchaînements : sans eux, la mesure est suspendue.
    pub fn set_tracking(&mut self, tracking: bool) {
        self.tracking = tracking;
    }

    fn store(&mut self, frame: [f32; 2]) -> bool {
        let length = self.reserve.len();
        if self.written as f64 - self.read >= (length - 2) as f64 {
            return false;
        }
        self.reserve[self.written % length] = frame;
        self.written += 1;
        true
    }

    /// Prochain échantillon de la réserve, lu `speed` fois plus vite que la vitesse normale du titre.
    fn take(&mut self, speed: f64) -> Option<[f32; 2]> {
        let whole = self.read as usize;
        if whole + 1 >= self.written {
            return None;
        }
        let length = self.reserve.len();
        let fraction = (self.read - whole as f64) as f32;
        let (first, second) = (self.reserve[whole % length], self.reserve[(whole + 1) % length]);
        self.read += self.step * speed;
        Some([first[0] + (second[0] - first[0]) * fraction, first[1] + (second[1] - first[1]) * fraction])
    }

    /// Reçoit le son du lecteur, renvoie ce qui doit être traité puis joué.
    pub fn process(&mut self, live: [f32; 2]) -> [f32; 2] {
        match std::mem::replace(&mut self.stage, Stage::Live) {
            Stage::Live => {
                if self.tracking {
                    self.tempo.feed((live[0] + live[1]) * 0.5);
                }
                live
            }
            Stage::Ahead => {
                // Réserve pleine : on arrête d'engranger plutôt que d'écraser ce qui n'a pas encore été joué.
                self.stage = if self.store(live) { Stage::Ahead } else { Stage::Sealed };
                self.take(1.0).unwrap_or(live)
            }
            Stage::Sealed => match self.take(1.0) {
                Some(frame) => {
                    self.stage = Stage::Sealed;
                    frame
                }
                None => live,
            },
            Stage::Cross(mut cross) => {
                let output = self.step_cross(&mut cross, live);
                cross.elapsed += 1.0;
                match output {
                    Some(frame) if cross.elapsed < cross.total && frame.iter().all(|sample| sample.is_finite()) => {
                        self.stage = Stage::Cross(cross);
                        frame
                    }
                    _ => live,
                }
            }
        }
    }

    fn coefficient(&self, frequency: f32) -> f32 {
        one_pole(frequency, self.sample_rate)
    }

    fn step_cross(&mut self, cross: &mut Cross, live: [f32; 2]) -> Option<[f32; 2]> {
        let progress = cross.elapsed / cross.total;
        if cross.kind == TransitionKind::Brake {
            let speed = (1.0 - progress).max(0.0);
            let frame = self.take(f64::from(speed))?;
            let gain = (speed * 3.0).min(1.0);
            return Some([frame[0] * gain, frame[1] * gain]);
        }
        let dry = self.take(1.0)?;
        let swap = span(BASS_SWAP_SPAN, progress);
        let entering = cross.incoming.highpass(live, self.coefficient(sweep((BASS_SWAP_HZ.1, BASS_SWAP_HZ.0), swap)));
        let leaving = match cross.kind {
            TransitionKind::Rise => cross.outgoing.highpass(dry, self.coefficient(sweep(RISE_HZ, progress))),
            TransitionKind::Sink => cross.outgoing.lowpass(dry, self.coefficient(sweep(SINK_HZ, progress))),
            TransitionKind::Echo => self.step_echo(cross, dry, progress),
            _ => cross.outgoing.highpass(dry, self.coefficient(sweep(BASS_SWAP_HZ, swap))),
        };
        let fade = if cross.kind == TransitionKind::Echo { 1.0 } else { (progress * FRAC_PI_2).cos() };
        let entry = (progress * FRAC_PI_2).sin();
        Some([leaving[0] * fade + entering[0] * entry, leaving[1] * fade + entering[1] * entry])
    }

    /// Le dernier temps avant la coupe part dans un écho ; le titre lui-même se tait.
    fn step_echo(&mut self, cross: &mut Cross, dry: [f32; 2], progress: f32) -> [f32; 2] {
        let cut = ECHO_START * cross.total;
        let ramp = RAMP_SECONDS * self.sample_rate;
        let direct = ((cut - cross.elapsed) / ramp).clamp(0.0, 1.0);
        let send = if cross.elapsed < cut && cross.elapsed >= cut - cross.beat as f32 { 1.0 } else { 0.0 };
        let tail = (1.0 - span((ECHO_START, 1.0), progress)).sqrt();
        let index = self.echo_head % cross.beat;
        let echoed = self.echo[index];
        self.echo[index] = [dry[0] * send + echoed[0] * ECHO_FEEDBACK, dry[1] * send + echoed[1] * ECHO_FEEDBACK];
        self.echo_head = (index + 1) % cross.beat;
        let wet = if cross.elapsed >= cut { tail } else { 0.0 };
        [dry[0] * direct + echoed[0] * wet, dry[1] * direct + echoed[1] * wet]
    }
}

struct TempoTracker {
    hop: usize,
    hop_rate: f32,
    counted: usize,
    energy: f32,
    previous: f32,
    low: f32,
    coefficient: f32,
    envelope: Vec<f32>,
    // Copie de l'enveloppe remise dans l'ordre du temps : la corrélation la parcourt sans modulo.
    unrolled: Vec<f32>,
    head: usize,
    filled: usize,
    since_estimate: usize,
    interval: usize,
    latest: Option<Tempo>,
}

impl TempoTracker {
    fn new(sample_rate: f32) -> Self {
        let hop = ((TEMPO_HOP_SECONDS * sample_rate) as usize).max(1);
        let hop_rate = sample_rate / hop as f32;
        Self {
            hop,
            hop_rate,
            counted: 0,
            energy: 0.0,
            previous: 0.0,
            low: 0.0,
            coefficient: one_pole(TEMPO_LOWPASS_HZ, sample_rate),
            envelope: vec![0.0; ((TEMPO_WINDOW_SECONDS * hop_rate) as usize).max(4)],
            unrolled: vec![0.0; ((TEMPO_WINDOW_SECONDS * hop_rate) as usize).max(4)],
            head: 0,
            filled: 0,
            since_estimate: 0,
            interval: ((TEMPO_INTERVAL_SECONDS * hop_rate) as usize).max(1),
            latest: None,
        }
    }

    fn feed(&mut self, sample: f32) {
        self.low += self.coefficient * (sample - self.low);
        self.energy += self.low * self.low;
        self.counted += 1;
        if self.counted < self.hop {
            return;
        }
        let level = (self.energy / self.hop as f32).sqrt();
        let rise = (level - self.previous).max(0.0);
        self.previous = level;
        self.energy = 0.0;
        self.counted = 0;
        self.envelope[self.head] = rise;
        self.head = (self.head + 1) % self.envelope.len();
        self.filled = (self.filled + 1).min(self.envelope.len());
        self.since_estimate += 1;
        if self.since_estimate >= self.interval && self.filled == self.envelope.len() {
            self.since_estimate = 0;
            let (recent, older) = self.envelope.split_at(self.head);
            self.unrolled[..older.len()].copy_from_slice(older);
            self.unrolled[older.len()..].copy_from_slice(recent);
            self.latest = self.estimate();
        }
    }

    fn correlation(&self, lag: usize) -> f32 {
        self.unrolled[lag..].iter().zip(&self.unrolled).map(|(late, early)| late * early).sum()
    }

    fn estimate(&self) -> Option<Tempo> {
        let power = self.correlation(0);
        if power < TEMPO_SILENCE {
            return None;
        }
        let shortest = (self.hop_rate * 60.0 / TEMPO_BPM_RANGE.1) as usize;
        let longest = ((self.hop_rate * 60.0 / TEMPO_BPM_RANGE.0) as usize).min(self.envelope.len() / 2);
        let (mut best_lag, mut best) = (0, 0.0);
        for lag in shortest.max(2)..=longest {
            let value = self.correlation(lag);
            if value > best {
                (best_lag, best) = (lag, value);
            }
        }
        if best_lag == 0 {
            return None;
        }
        // Le vrai maximum tombe entre deux décalages entiers : une parabole par ses voisins l'approche.
        let (before, after) = (self.correlation(best_lag - 1), self.correlation(best_lag + 1));
        let curve = before - 2.0 * best + after;
        let offset = if curve < 0.0 { (0.5 * (before - after) / curve).clamp(-0.5, 0.5) } else { 0.0 };
        let bpm = 60.0 * self.hop_rate / (best_lag as f32 + offset);
        Some(Tempo { bpm, confidence: (best / power).clamp(0.0, 1.0) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f32 = 48_000.0;
    const KINDS: [TransitionKind; 5] = [TransitionKind::Blend, TransitionKind::Rise, TransitionKind::Sink, TransitionKind::Echo, TransitionKind::Brake];

    fn click(frame: usize, bpm: f32) -> f32 {
        let period = (RATE * 60.0 / bpm) as usize;
        let phase = frame % period;
        if phase < 2_400 { (TAU * 60.0 * phase as f32 / RATE).sin() * (1.0 - phase as f32 / 2_400.0) } else { 0.0 }
    }

    #[test]
    fn measures_the_tempo_of_a_regular_pulse() {
        for bpm in [90.0, 120.0, 140.0] {
            let mut deck = Deck::new(RATE);
            for frame in 0..(RATE as usize * 12) {
                let sample = click(frame, bpm);
                deck.process([sample, sample]);
            }
            let tempo = deck.tempo().expect("pulsation régulière");
            assert!((tempo.bpm - bpm).abs() < bpm * 0.02, "{bpm} BPM mesuré à {}", tempo.bpm);
        }
    }

    #[test]
    fn silence_has_no_tempo() {
        let mut deck = Deck::new(RATE);
        for _ in 0..(RATE as usize * 12) {
            deck.process([0.0; 2]);
        }
        assert_eq!(deck.tempo(), None);
    }

    fn tone(frame: usize, hertz: f32) -> [f32; 2] {
        let sample = (TAU * hertz * frame as f32 / RATE).sin() * 0.5;
        [sample, sample]
    }

    #[test]
    fn the_sped_up_player_is_heard_at_its_normal_speed() {
        let mut deck = Deck::new(RATE);
        deck.start(Transition::Preroll { factor: 1.5 });
        // La lecture démarre un échantillon après l'écriture : il en faut deux pour interpoler.
        let worst = (0..RATE as usize)
            .map(|frame| (deck.process(tone(frame, 660.0))[0] - tone(frame.max(1) - 1, 440.0)[0]).abs())
            .fold(0.0, f32::max);
        assert!(worst < 0.01, "écart {worst}");
    }

    #[test]
    fn the_reserve_keeps_playing_once_the_player_has_moved_on() {
        let mut deck = Deck::new(RATE);
        deck.start(Transition::Preroll { factor: 1.5 });
        let ahead = 3 * RATE as usize;
        for frame in 0..ahead {
            deck.process(tone(frame, 660.0));
        }
        deck.start(Transition::Seal);
        let expected = ahead / 2;
        let mut kept = 0;
        while kept < expected * 2 && deck.process([9.0, 9.0])[0] != 9.0 {
            kept += 1;
        }
        assert!(kept.abs_diff(expected) < 8, "{kept} échantillons gardés, {expected} attendus");
    }

    #[test]
    fn every_transition_mixes_both_tracks_then_returns_to_the_live_sound() {
        for kind in KINDS {
            let mut deck = Deck::new(RATE);
            deck.start(Transition::Preroll { factor: 1.5 });
            for frame in 0..4 * RATE as usize {
                deck.process(tone(frame, 660.0));
            }
            deck.start(Transition::Seal);
            deck.start(Transition::Cross { kind, beat_seconds: Some(0.5) });
            let mut frames = 0;
            let mut peak = 0.0_f32;
            while frames < 4 * RATE as usize {
                let output = deck.process([0.25, 0.25]);
                if matches!(deck.stage, Stage::Live) {
                    break;
                }
                peak = peak.max(output[0].abs());
                frames += 1;
            }
            assert!(matches!(deck.stage, Stage::Live), "{kind:?} ne rend pas la main");
            assert!(frames > RATE as usize / 2, "{kind:?} trop court : {frames}");
            assert!(peak.is_finite() && peak < 1.5, "{kind:?} crête {peak}");
            assert_eq!(deck.process([0.25, 0.25]), [0.25, 0.25]);
        }
    }

    #[test]
    fn cancelling_returns_to_the_live_sound_at_once() {
        let mut deck = Deck::new(RATE);
        deck.start(Transition::Preroll { factor: f32::NAN });
        deck.start(Transition::Preroll { factor: 99.0 });
        for frame in 0..RATE as usize {
            deck.process(tone(frame, 660.0));
        }
        deck.start(Transition::Cancel);
        assert_eq!(deck.process([0.1, -0.1]), [0.1, -0.1]);
        deck.start(Transition::Cross { kind: TransitionKind::Blend, beat_seconds: None });
        assert_eq!(deck.process([0.2, -0.2]), [0.2, -0.2]);
    }

    #[test]
    fn a_full_reserve_stops_filling_instead_of_overwriting() {
        let mut deck = Deck::new(RATE);
        deck.start(Transition::Preroll { factor: 2.0 });
        for frame in 0..40 * RATE as usize {
            assert!(deck.process(tone(frame, 880.0))[0].abs() <= 0.51);
        }
    }
}
