//! Moteur : capte le son des processus, le traite, le rejoue sur la sortie par défaut.
//! Ce fichier porte ce qui ne dépend pas du système ; la capture et la sortie sont dans `mac` et `win`.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, TryLockError};
use std::time::Instant;

use crate::dsp::Processor;
#[cfg(target_os = "macos")]
use crate::mac::Backend;
use crate::params::{Params, Settings};
use crate::transition::{Deck, Tempo, Transition};
#[cfg(windows)]
use crate::win::Backend;
use crate::{EngineError, Stats};

const PEAK_MEMORY_SECONDS: f32 = 1.0;
/// Bandes des jauges de niveau : graves, médiums, aigus.
pub const METER_BANDS: usize = 3;
const METER_CROSSOVERS_HZ: [f32; METER_BANDS - 1] = [250.0, 2_500.0];
const METER_MEMORY_SECONDS: f32 = 0.12;
const METER_SILENCE: f32 = 1e-15;
/// Silence d'entrée au-delà duquel plus aucune queue d'écho ou de réverbération n'est audible :
/// le traitement cesse alors, jusqu'au prochain échantillon non nul.
const IDLE_AFTER_SECONDS: f32 = 12.0;

pub(crate) struct Shared {
    settings: Mutex<Settings>,
    generation: AtomicU64,
    frames: AtomicU64,
    busy_nanos: AtomicU64,
    input_peak: AtomicU32,
    output_peak: AtomicU32,
    levels: [AtomicU32; METER_BANDS],
    sample_rate: AtomicU32,
    latency_frames: AtomicU32,
    pub(crate) rebuilds: AtomicU32,
    transition: Mutex<Option<Transition>>,
    transition_requests: AtomicU64,
    tempo_bpm: AtomicU32,
    tempo_confidence: AtomicU32,
    tempo_tracking: AtomicBool,
    pub(crate) failure: Mutex<Option<EngineError>>,
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // Les sections protégées ne font que copier une valeur : un verrou empoisonné reste cohérent.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct Engine {
    shared: Arc<Shared>,
    /// Chaîne de capture et de sortie du système ; l'abandonner rend à l'app son son normal.
    _backend: Backend,
}

impl Engine {
    /// Capte le son des processus `pids` et le remplace par sa version traitée, jusqu'au `Drop`.
    pub fn start(pids: &[i32], params: Params) -> Result<Engine, EngineError> {
        let shared = Arc::new(Shared {
            settings: Mutex::new(Settings::from(&params)),
            generation: AtomicU64::new(0),
            frames: AtomicU64::new(0),
            busy_nanos: AtomicU64::new(0),
            input_peak: AtomicU32::new(0),
            output_peak: AtomicU32::new(0),
            levels: [const { AtomicU32::new(0) }; METER_BANDS],
            sample_rate: AtomicU32::new(0),
            latency_frames: AtomicU32::new(0),
            rebuilds: AtomicU32::new(0),
            transition: Mutex::new(None),
            transition_requests: AtomicU64::new(0),
            tempo_bpm: AtomicU32::new(0),
            tempo_confidence: AtomicU32::new(0),
            tempo_tracking: AtomicBool::new(true),
            failure: Mutex::new(None),
        });
        let backend = Backend::start(pids, &shared)?;
        Ok(Engine { shared, _backend: backend })
    }

    /// Applique de nouveaux réglages ; le rappel audio les rejoint progressivement, sans clic.
    pub fn set_params(&self, params: Params) {
        let settings = Settings::from(&params);
        let mut current = lock(&self.shared.settings);
        *current = settings;
        self.shared.generation.fetch_add(1, Ordering::Release);
    }

    /// Active ou suspend la mesure du tempo, utile seulement aux enchaînements.
    pub fn set_tempo_tracking(&self, tracking: bool) {
        self.shared.tempo_tracking.store(tracking, Ordering::Relaxed);
    }

    /// Lance un enchaînement : la fin de ce qui vient d'être joué est rejouée par-dessus la suite.
    pub fn start_transition(&self, transition: Transition) {
        *lock(&self.shared.transition) = Some(transition);
        self.shared.transition_requests.fetch_add(1, Ordering::Release);
    }

    /// Tempo du son capté sur les dernières secondes, s'il a une pulsation mesurable.
    pub fn tempo(&self) -> Option<Tempo> {
        let bpm = f32::from_bits(self.shared.tempo_bpm.load(Ordering::Relaxed));
        let confidence = f32::from_bits(self.shared.tempo_confidence.load(Ordering::Relaxed));
        (bpm > 0.0).then_some(Tempo { bpm, confidence })
    }

    pub fn stats(&self) -> Stats {
        let shared = &self.shared;
        let sample_rate = f32::from_bits(shared.sample_rate.load(Ordering::Relaxed));
        let frames_processed = shared.frames.load(Ordering::Relaxed);
        let audio_seconds = frames_processed as f64 / f64::from(sample_rate.max(1.0));
        let busy_seconds = shared.busy_nanos.load(Ordering::Relaxed) as f64 / 1e9;
        Stats {
            frames_processed,
            input_peak: f32::from_bits(shared.input_peak.load(Ordering::Relaxed)),
            output_peak: f32::from_bits(shared.output_peak.load(Ordering::Relaxed)),
            sample_rate,
            added_latency_seconds: shared.latency_frames.load(Ordering::Relaxed) as f32 / sample_rate.max(1.0),
            processing_load: if audio_seconds > 0.0 { (busy_seconds / audio_seconds) as f32 } else { 0.0 },
            rebuilds: shared.rebuilds.load(Ordering::Relaxed),
        }
    }

    /// Niveau instantané du son joué, par bande (graves, médiums, aigus), 1.0 = pleine échelle.
    pub fn levels(&self) -> [f32; METER_BANDS] {
        let mut levels = [0.0; METER_BANDS];
        for (level, shared) in levels.iter_mut().zip(&self.shared.levels) {
            *level = f32::from_bits(shared.load(Ordering::Relaxed));
        }
        levels
    }

    /// Erreur rencontrée en reconstruisant la chaîne après un changement de sortie audio.
    /// Tant qu'elle est présente, le son de l'app est joué sans traitement.
    pub fn failure(&self) -> Option<EngineError> {
        lock(&self.shared.failure).clone()
    }
}

/// Sépare le son joué en trois bandes par deux filtres du premier ordre et retient la crête de chacune.
struct Meter {
    coefficients: [f32; METER_BANDS - 1],
    states: [f32; METER_BANDS - 1],
    block: [f32; METER_BANDS],
    levels: [f32; METER_BANDS],
}

impl Meter {
    fn new(sample_rate: f32) -> Self {
        let coefficients = METER_CROSSOVERS_HZ.map(|frequency| 1.0 - (-std::f32::consts::TAU * frequency / sample_rate).exp());
        Self { coefficients, states: [0.0; METER_BANDS - 1], block: [0.0; METER_BANDS], levels: [0.0; METER_BANDS] }
    }

    fn feed(&mut self, sample: f32) {
        for (state, coefficient) in self.states.iter_mut().zip(self.coefficients) {
            *state += coefficient * (sample - *state);
        }
        let [low, low_and_mid] = self.states;
        for (peak, band) in self.block.iter_mut().zip([low, low_and_mid - low, sample - low_and_mid]) {
            *peak = peak.max(band.abs());
        }
    }

    fn finish(&mut self, fade: f32) -> [f32; METER_BANDS] {
        for (level, peak) in self.levels.iter_mut().zip(self.block) {
            *level = peak.max(*level * fade);
        }
        self.block = [0.0; METER_BANDS];
        // Un filtre qui s'éteint sur du silence finit en nombres dénormalisés, très lents à calculer.
        for state in &mut self.states {
            if state.abs() < METER_SILENCE {
                *state = 0.0;
            }
        }
        self.levels
    }
}

/// Traitement d'un flux, de l'échantillon capté à l'échantillon rejoué. Il est appelé par le fil audio du système :
/// ni allocation, ni attente, ni entrée/sortie.
pub(crate) struct Chain {
    shared: Arc<Shared>,
    processor: Processor,
    deck: Deck,
    seen_generation: u64,
    seen_transitions: u64,
    sample_rate: f32,
    input_peak: f32,
    output_peak: f32,
    block_output_peak: f32,
    meter: Meter,
    silent_frames: u64,
}

impl Chain {
    pub(crate) fn new(shared: &Arc<Shared>, sample_rate: f32) -> Self {
        // La génération est lue avant les réglages : un changement survenu entre les deux sera simplement relu.
        let seen_generation = shared.generation.load(Ordering::Acquire);
        let mut processor = Processor::new(sample_rate);
        processor.set_settings(*lock(&shared.settings));
        shared.sample_rate.store(sample_rate.to_bits(), Ordering::Relaxed);
        Self {
            shared: Arc::clone(shared),
            processor,
            deck: Deck::new(sample_rate),
            seen_generation,
            seen_transitions: shared.transition_requests.load(Ordering::Acquire),
            sample_rate,
            input_peak: 0.0,
            output_peak: 0.0,
            block_output_peak: 0.0,
            meter: Meter::new(sample_rate),
            silent_frames: 0,
        }
    }

    /// Ouvre un bloc : reprend les réglages et les enchaînements demandés depuis le précédent.
    pub(crate) fn begin(&mut self) -> Instant {
        let started = Instant::now();
        self.adopt_new_settings();
        self.adopt_transition();
        self.deck.set_tracking(self.shared.tempo_tracking.load(Ordering::Relaxed));
        started
    }

    /// Plus rien à faire entendre : l'entrée est muette depuis assez longtemps pour que toute queue soit éteinte.
    pub(crate) fn settled(&self) -> bool {
        self.deck.is_live() && self.silent_frames as f32 > IDLE_AFTER_SECONDS * self.sample_rate
    }

    /// Note la crête d'entrée du bloc et dit s'il faut le traiter.
    pub(crate) fn hears(&mut self, frames: usize, input_peak: f32) -> bool {
        self.silent_frames = if input_peak == 0.0 { self.silent_frames.saturating_add(frames as u64) } else { 0 };
        !self.settled()
    }

    pub(crate) fn frame(&mut self, dry: [f32; 2]) -> [f32; 2] {
        let [mixed_left, mixed_right] = self.deck.process(dry);
        let (left, right) = self.processor.process(mixed_left, mixed_right);
        self.block_output_peak = self.block_output_peak.max(left.abs()).max(right.abs());
        self.meter.feed((left + right) * 0.5);
        [left, right]
    }

    /// Ferme un bloc de `frames` trames ; `transit_frames` est le retard ajouté par le passage dans le moteur.
    pub(crate) fn end(&mut self, frames: usize, input_peak: f32, transit_frames: f64, started: Instant) {
        let latency_frames = transit_frames.clamp(0.0, f64::from(self.sample_rate)) as u32 + self.processor.latency_frames() as u32;
        self.shared.latency_frames.store(latency_frames, Ordering::Relaxed);
        let output_peak = std::mem::take(&mut self.block_output_peak);
        self.publish(frames, input_peak, output_peak, started);
    }

    fn adopt_new_settings(&mut self) {
        let generation = self.shared.generation.load(Ordering::Acquire);
        if generation == self.seen_generation {
            return;
        }
        // `try_lock` : si l'interface écrit à cet instant, on réessaie au rappel suivant plutôt que d'attendre.
        let settings = match self.shared.settings.try_lock() {
            Ok(settings) => *settings,
            Err(TryLockError::Poisoned(poisoned)) => **poisoned.get_ref(),
            Err(TryLockError::WouldBlock) => return,
        };
        self.processor.set_settings(settings);
        self.seen_generation = generation;
    }

    fn adopt_transition(&mut self) {
        let requests = self.shared.transition_requests.load(Ordering::Acquire);
        if requests == self.seen_transitions {
            return;
        }
        let transition = match self.shared.transition.try_lock() {
            Ok(mut slot) => slot.take(),
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner().take(),
            Err(TryLockError::WouldBlock) => return,
        };
        if let Some(transition) = transition {
            self.deck.start(transition);
        }
        self.seen_transitions = requests;
    }

    fn publish(&mut self, frames: usize, input_peak: f32, output_peak: f32, started: Instant) {
        let fade = (-(frames as f32) / (PEAK_MEMORY_SECONDS * self.sample_rate)).exp();
        self.input_peak = input_peak.max(self.input_peak * fade);
        self.output_peak = output_peak.max(self.output_peak * fade);
        let shared = &self.shared;
        shared.input_peak.store(self.input_peak.to_bits(), Ordering::Relaxed);
        shared.output_peak.store(self.output_peak.to_bits(), Ordering::Relaxed);
        let meter_fade = (-(frames as f32) / (METER_MEMORY_SECONDS * self.sample_rate)).exp();
        for (slot, level) in shared.levels.iter().zip(self.meter.finish(meter_fade)) {
            slot.store(level.to_bits(), Ordering::Relaxed);
        }
        let tempo = self.deck.tempo();
        shared.tempo_bpm.store(tempo.map_or(0.0, |tempo| tempo.bpm).to_bits(), Ordering::Relaxed);
        shared.tempo_confidence.store(tempo.map_or(0.0, |tempo| tempo.confidence).to_bits(), Ordering::Relaxed);
        shared.frames.fetch_add(frames as u64, Ordering::Relaxed);
        shared.busy_nanos.fetch_add(started.elapsed().as_nanos() as u64, Ordering::Relaxed);
    }
}
