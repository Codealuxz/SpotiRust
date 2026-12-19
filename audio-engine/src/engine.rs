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
use crate::separator::{Control, Ports, Separator};
use crate::speed::Speed;
use crate::turntable::{Spin, Turntable};
#[cfg(windows)]
use crate::win::Backend;
#[cfg(not(any(target_os = "macos", windows)))]
use crate::linux::Backend;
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
/// Atténuation demandée à l'app pendant la capture (−40 dB) : le partage d'écran, qui entend le son de l'app
/// avant la coupure du tap, n'en reçoit qu'un murmure sous la version traitée.
pub const SOURCE_GAIN: f32 = 0.01;
/// Au-delà, le son capté n'est pas atténué : le compenser le rendrait assourdissant.
#[cfg(target_os = "macos")]
const SOURCE_TRIP_PEAK: f32 = 1.5;
/// Avance que garde la file du karaoké avant de jouer : le modèle rend son travail par paquets d'une demi-seconde.
/// Le volume glisse sur ce temps vers sa nouvelle valeur : assez court pour suivre la barre, assez long pour ne pas craquer.
const VOLUME_GLIDE_SECONDS: f32 = 0.015;
const KARAOKE_PRIME_SECONDS: f32 = 1.0;
const KARAOKE_PRIME_MAX_SECONDS: f32 = 4.0;
const KARAOKE_FADE_SECONDS: f32 = 0.06;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KaraokeStatus {
    Off,
    Loading,
    Ready,
    Failed,
}

pub(crate) struct Shared {
    settings: Mutex<Settings>,
    generation: AtomicU64,
    pub(crate) frames: AtomicU64,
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
    source_compensation: AtomicU32,
    source_tripped: AtomicBool,
    volume: AtomicU32,
    plugins: crate::plugins::PluginShared,
    spin: Mutex<Option<(Spin, f32)>>,
    spin_requests: AtomicU64,
    cut_requests: AtomicU64,
    karaoke: Mutex<Option<(Ports, Arc<Control>)>>,
    karaoke_requests: AtomicU64,
    /// Retard réel du son séparé, en trames : ce qui a été déposé et n'est pas encore ressorti.
    karaoke_latency: AtomicU64,
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // Les sections protégées ne font que copier une valeur : un verrou empoisonné reste cohérent.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct Engine {
    shared: Arc<Shared>,
    /// Séparateur du karaoké et nombre de reconstructions de la chaîne quand il a été branché.
    separator: Mutex<Option<(Separator, u32)>>,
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
            source_compensation: AtomicU32::new(1.0f32.to_bits()),
            volume: AtomicU32::new(1.0f32.to_bits()),
            plugins: crate::plugins::PluginShared::default(),
            source_tripped: AtomicBool::new(false),
            spin: Mutex::new(None),
            spin_requests: AtomicU64::new(0),
            cut_requests: AtomicU64::new(0),
            karaoke: Mutex::new(None),
            karaoke_requests: AtomicU64::new(0),
            karaoke_latency: AtomicU64::new(0),
        });
        let backend = Backend::start(pids, &shared)?;
        Ok(Engine { shared, separator: Mutex::new(None), _backend: backend })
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

    /// L'app joue désormais à `gain` (1 = volume normal) : le moteur remonte le son capté d'autant.
    pub fn set_source_gain(&self, gain: f32) {
        let compensation = if gain.is_finite() && gain > 0.0 { (1.0 / gain).clamp(1.0, 1.0 / SOURCE_GAIN) } else { 1.0 };
        self.shared.source_tripped.store(false, Ordering::Relaxed);
        self.shared.source_compensation.store(compensation.to_bits(), Ordering::Release);
    }

    /// Volume d'écoute appliqué en sortie : il s'entend tout de suite, quel que soit le retard du traitement.
    pub fn set_volume(&self, volume: f32) {
        let volume = if volume.is_finite() { volume.clamp(0.0, 1.0) } else { 1.0 };
        self.shared.volume.store(volume.to_bits(), Ordering::Relaxed);
    }

    /// Remplace la rangée de plugins, dans cet ordre. Les instances sont construites ici, hors du fil audio.
    pub fn set_plugins(&self, specs: Vec<crate::plugins::PluginSpec>) {
        let rate = f32::from_bits(self.shared.sample_rate.load(Ordering::Relaxed));
        self.shared.plugins.replace(specs, if rate > 0.0 { rate } else { 48_000.0 });
    }

    /// Plugins retirés de la rangée depuis le dernier appel, avec la raison : plantage, boucle sans fin, export manquant.
    pub fn take_plugin_failures(&self) -> Vec<(String, String)> {
        self.shared.plugins.take_failures()
    }

    /// Fait ralentir le son jusqu'à l'arrêt, ou le fait repartir de l'arrêt, en `seconds` secondes.
    pub fn spin(&self, spin: Spin, seconds: f32) {
        *lock(&self.shared.spin) = Some((spin, seconds));
        self.shared.spin_requests.fetch_add(1, Ordering::Release);
    }

    /// Un autre titre ou un autre passage arrive : la fin de l'ancien, encore en réserve, ne sera pas jouée.
    pub fn expect_cut(&self) {
        self.shared.cut_requests.fetch_add(1, Ordering::Release);
    }

    /// Branche le modèle du karaoké, ou le retire avec `None`. Sans effet tant que la sortie n'a pas démarré.
    pub fn set_karaoke_model(&self, model: Option<&std::path::Path>) {
        let mut slot = lock(&self.separator);
        let rebuilds = self.shared.rebuilds.load(Ordering::Relaxed);
        let Some(model) = model else {
            *slot = None;
            return;
        };
        // Une chaîne reconstruite (changement de sortie) a perdu ses files : il faut un séparateur neuf.
        if slot.as_ref().is_some_and(|(separator, built)| *built == rebuilds && !separator.control.has_failed()) {
            return;
        }
        let sample_rate = f32::from_bits(self.shared.sample_rate.load(Ordering::Relaxed));
        if sample_rate <= 0.0 {
            return;
        }
        *slot = None;
        let (separator, ports) = Separator::start(model, sample_rate);
        *lock(&self.shared.karaoke) = Some((ports, Arc::clone(&separator.control)));
        self.shared.karaoke_requests.fetch_add(1, Ordering::Release);
        *slot = Some((separator, rebuilds));
    }

    pub fn karaoke_status(&self) -> KaraokeStatus {
        match lock(&self.separator).as_ref() {
            None => KaraokeStatus::Off,
            Some((separator, _)) if separator.control.has_failed() => KaraokeStatus::Failed,
            Some((separator, _)) if separator.control.is_ready() => KaraokeStatus::Ready,
            Some(_) => KaraokeStatus::Loading,
        }
    }

    /// Retard du son pendant que le karaoké joue, en millisecondes.
    pub fn karaoke_latency_ms(&self) -> u32 {
        let sample_rate = f32::from_bits(self.shared.sample_rate.load(Ordering::Relaxed));
        if sample_rate <= 0.0 {
            return 0;
        }
        (self.shared.karaoke_latency.load(Ordering::Relaxed) as f32 / sample_rate * 1_000.0) as u32
    }

    /// Durée du dernier passage du modèle, en millisecondes.
    pub fn karaoke_run_millis(&self) -> Option<f32> {
        lock(&self.separator).as_ref().map(|(separator, _)| separator.control.run_millis())
    }

    /// Vrai une fois si la compensation a été coupée parce que le son capté n'était pas atténué.
    pub fn take_source_trip(&self) -> bool {
        self.shared.source_tripped.swap(false, Ordering::Relaxed)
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
    turntable: Turntable,
    speed: Speed,
    seen_spins: u64,
    seen_cuts: u64,
    karaoke: Option<(Ports, Arc<Control>)>,
    seen_karaoke: u64,
    karaoke_amount: f32,
    karaoke_on: bool,
    karaoke_mix: f32,
    karaoke_primed: bool,
    karaoke_prime: usize,
    karaoke_pushed: u64,
    karaoke_popped: u64,
    seen_generation: u64,
    seen_transitions: u64,
    sample_rate: f32,
    input_peak: f32,
    output_peak: f32,
    block_output_peak: f32,
    meter: Meter,
    silent_frames: u64,
    volume: f32,
    volume_step: f32,
    rack: crate::plugins::Rack,
}

impl Chain {
    pub(crate) fn new(shared: &Arc<Shared>, sample_rate: f32) -> Self {
        // La génération est lue avant les réglages : un changement survenu entre les deux sera simplement relu.
        let seen_generation = shared.generation.load(Ordering::Acquire);
        let mut processor = Processor::new(sample_rate);
        let settings = *lock(&shared.settings);
        processor.set_settings(settings);
        // Une chaîne refaite reprend la vitesse en cours : sans cela, elle attendrait le prochain geste sur le curseur.
        let mut speed = Speed::new(sample_rate);
        speed.configure(settings.speed_on, settings.speed, settings.speed_source, settings.playing);
        shared.sample_rate.store(sample_rate.to_bits(), Ordering::Relaxed);
        Self {
            shared: Arc::clone(shared),
            processor,
            deck: Deck::new(sample_rate),
            turntable: Turntable::new(sample_rate),
            speed,
            seen_spins: shared.spin_requests.load(Ordering::Acquire),
            seen_cuts: shared.cut_requests.load(Ordering::Acquire),
            karaoke: None,
            seen_karaoke: 0,
            // Réglage de départ : sans lui, un karaoké demandé avant le démarrage du moteur attendrait le prochain changement.
            karaoke_amount: settings.karaoke,
            karaoke_on: false,
            karaoke_mix: 0.0,
            karaoke_primed: false,
            karaoke_prime: (KARAOKE_PRIME_SECONDS * sample_rate) as usize,
            karaoke_pushed: 0,
            karaoke_popped: 0,
            seen_generation,
            seen_transitions: shared.transition_requests.load(Ordering::Acquire),
            sample_rate,
            input_peak: 0.0,
            output_peak: 0.0,
            block_output_peak: 0.0,
            meter: Meter::new(sample_rate),
            silent_frames: 0,
            volume: f32::from_bits(shared.volume.load(Ordering::Relaxed)),
            volume_step: 1.0 - (-1.0 / (VOLUME_GLIDE_SECONDS * sample_rate)).exp(),
            rack: crate::plugins::Rack::new(shared.plugins.slots_for(sample_rate)),
        }
    }

    /// Ouvre un bloc : reprend les réglages et les enchaînements demandés depuis le précédent.
    pub(crate) fn begin(&mut self) -> Instant {
        let started = Instant::now();
        self.adopt_new_settings();
        self.adopt_transition();
        self.adopt_spin();
        let cuts = self.shared.cut_requests.load(Ordering::Acquire);
        if cuts != self.seen_cuts {
            self.seen_cuts = cuts;
            self.speed.expect_cut();
        }
        self.adopt_karaoke();
        self.deck.set_tracking(self.shared.tempo_tracking.load(Ordering::Relaxed));
        started
    }

    /// Plus rien à faire entendre : l'entrée est muette depuis assez longtemps pour que toute queue soit éteinte.
    pub(crate) fn settled(&self) -> bool {
        self.deck.is_live() && self.speed.is_empty() && self.silent_frames as f32 > IDLE_AFTER_SECONDS * self.sample_rate
    }

    #[cfg(target_os = "macos")]
    /// Gain à appliquer au son capté pour défaire l'atténuation de l'app. Un bloc trop fort pour avoir été atténué
    /// coupe la compensation jusqu'à la prochaine demande, plutôt que de le jouer cent fois plus fort.
    pub(crate) fn source_compensation(&self, input_peak: f32) -> f32 {
        let compensation = f32::from_bits(self.shared.source_compensation.load(Ordering::Acquire));
        if compensation > 1.0 && input_peak * compensation > SOURCE_TRIP_PEAK {
            self.shared.source_compensation.store(1.0f32.to_bits(), Ordering::Release);
            self.shared.source_tripped.store(true, Ordering::Relaxed);
            return 1.0;
        }
        compensation
    }

    /// Note la crête d'entrée du bloc et dit s'il faut le traiter.
    pub(crate) fn hears(&mut self, frames: usize, input_peak: f32) -> bool {
        self.silent_frames = if input_peak == 0.0 { self.silent_frames.saturating_add(frames as u64) } else { 0 };
        !self.settled()
    }

    pub(crate) fn frame(&mut self, dry: [f32; 2]) -> [f32; 2] {
        let dry = self.karaoke(dry);
        let [mixed_left, mixed_right] = self.deck.process(self.turntable.process(self.speed.process(dry)));
        let (left, right) = self.processor.process(mixed_left, mixed_right);
        let [left, right] = self.rack.frame([left, right], &self.shared.plugins);
        self.block_output_peak = self.block_output_peak.max(left.abs()).max(right.abs());
        self.meter.feed((left + right) * 0.5);
        let target = f32::from_bits(self.shared.volume.load(Ordering::Relaxed));
        self.volume += (target - self.volume) * self.volume_step;
        [left * self.volume, right * self.volume]
    }

    /// Ferme un bloc de `frames` trames ; `transit_frames` est le retard ajouté par le passage dans le moteur.
    pub(crate) fn end(&mut self, frames: usize, input_peak: f32, transit_frames: f64, started: Instant) {
        let latency_frames = transit_frames.clamp(0.0, f64::from(self.sample_rate)) as u32 + self.processor.latency_frames() as u32 + self.rack.latency_frames() as u32;
        self.rack.adopt(&self.shared.plugins);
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
        self.speed.configure(settings.speed_on, settings.speed, settings.speed_source, settings.playing);
        self.karaoke_amount = settings.karaoke;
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

    fn adopt_karaoke(&mut self) {
        let requests = self.shared.karaoke_requests.load(Ordering::Acquire);
        if requests == self.seen_karaoke {
            return;
        }
        let link = match self.shared.karaoke.try_lock() {
            Ok(mut slot) => slot.take(),
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner().take(),
            Err(TryLockError::WouldBlock) => return,
        };
        if link.is_some() {
            // L'ancien lien est rendu au fil de contrôle par le même emplacement, pour ne rien libérer ici.
            let old = self.karaoke.take();
            self.karaoke = link;
            self.karaoke_on = false;
            self.karaoke_mix = 0.0;
            if let (Some(old), Ok(mut slot)) = (old, self.shared.karaoke.try_lock()) {
                *slot = Some(old);
            }
        }
        self.seen_karaoke = requests;
    }

    /// Remplace le son capté par sa version sans voix, rendue en retard par le modèle. Les bascules se font en fondu.
    fn karaoke(&mut self, dry: [f32; 2]) -> [f32; 2] {
        let Some((ports, control)) = &mut self.karaoke else { return dry };
        let wanted = self.karaoke_amount > 0.0 && control.is_ready();
        if wanted && !self.karaoke_on {
            self.karaoke_on = true;
            self.karaoke_primed = false;
            control.request_reset();
            while ports.separated.pop().is_ok() {}
            self.karaoke_pushed = 0;
            self.karaoke_popped = 0;
            self.shared.karaoke_latency.store(0, Ordering::Relaxed);
        }
        if !self.karaoke_on {
            return dry;
        }
        if wanted && ports.captured.push(dry).is_ok() {
            self.karaoke_pushed += 1;
        }
        let fade = 1.0 / (KARAOKE_FADE_SECONDS * self.sample_rate);
        if !self.karaoke_primed {
            if wanted && ports.separated.slots() >= self.karaoke_prime {
                self.karaoke_primed = true;
            } else {
                self.karaoke_mix = (self.karaoke_mix - fade).max(0.0);
                if !wanted {
                    self.karaoke_on = false;
                }
                return dry;
            }
        }
        let target = if wanted { 1.0 } else { 0.0 };
        self.karaoke_mix = if target > self.karaoke_mix { (self.karaoke_mix + fade).min(1.0) } else { (self.karaoke_mix - fade).max(0.0) };
        let delayed = match ports.separated.pop() {
            Ok([instrumental_left, instrumental_right, original_left, original_right]) => {
                self.karaoke_popped += 1;
                self.shared.karaoke_latency.store(self.karaoke_pushed.saturating_sub(self.karaoke_popped), Ordering::Relaxed);
                let amount = self.karaoke_amount.clamp(0.0, 1.0);
                [original_left + (instrumental_left - original_left) * amount, original_right + (instrumental_right - original_right) * amount]
            }
            Err(_) => {
                // File vide : le modèle n'a pas suivi. On garde plus d'avance pour la suite.
                self.karaoke_primed = false;
                self.karaoke_prime = (self.karaoke_prime * 2).min((KARAOKE_PRIME_MAX_SECONDS * self.sample_rate) as usize);
                return dry;
            }
        };
        if !wanted && self.karaoke_mix == 0.0 {
            self.karaoke_on = false;
        }
        [0, 1].map(|channel| dry[channel] + (delayed[channel] - dry[channel]) * self.karaoke_mix)
    }

    fn adopt_spin(&mut self) {
        let requests = self.shared.spin_requests.load(Ordering::Acquire);
        if requests == self.seen_spins {
            return;
        }
        let spin = match self.shared.spin.try_lock() {
            Ok(mut slot) => slot.take(),
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner().take(),
            Err(TryLockError::WouldBlock) => return,
        };
        if let Some((spin, seconds)) = spin {
            self.turntable.spin(spin, seconds);
        }
        self.seen_spins = requests;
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
