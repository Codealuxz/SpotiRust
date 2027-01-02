//! Pilote le moteur d'effets : démarrage à la demande, suivi du processus audio de la vue web,
//! niveaux pour les jauges de l'interface.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use audiofx::{Band, Engine, EngineError, KaraokeStatus, METER_BANDS, Params, Spin, Tempo, Transition, TransitionKind, find_audio_pids, restore_app_volume};
#[cfg(target_os = "macos")]
use audiofx::SOURCE_GAIN;
use serde::Deserialize;

use crate::groove::{Groove, Pulse};
use crate::haptic::{self, Haptic};
use crate::trackpad;
use crate::karaoke_model;

const LATENCY_STEP_MS: u32 = 50;
const TICK: Duration = Duration::from_millis(50);
const PIDS_RELIST_DELAY: Duration = Duration::from_secs(10);
// Sans jauges à l'écran ou en pause, le pilote ne fait que surveiller la capture.
const QUIET_TICK: Duration = Duration::from_millis(500);
/// Le son haptique suit la musique : il lui faut un niveau relu plus souvent que pour un simple affichage.
const BEAT_TICK: Duration = Duration::from_millis(10);
/// Un casque sans fil joue le son en retard : les secousses peuvent être retardées d'autant, jamais plus.
const BEAT_DELAY_MAX_MS: u32 = 500;
const BEAT_POWER_MAX: f32 = 2.0;

const RETRY_DELAY: Duration = Duration::from_secs(1);
const IDLE_DELAY: Duration = Duration::from_secs(3600);
const PROCESS_CHECK_DELAY: Duration = Duration::from_secs(2);
/// Un tap sans autorisation ne renvoie que du silence : passé ce délai en lecture, on relance.
const SILENCE_LIMIT: Duration = Duration::from_secs(5);
/// Laisse le temps de répondre à la demande d'autorisation de macOS avant d'abandonner. Chaque relance coupe le son
/// un instant (le tap rend la source muette) : au-delà de trois, la musique hacherait pendant une minute.
const SILENT_STARTS_LIMIT: u32 = 3;
/// Le moteur compte les trames qu'il traite : en lecture, un compteur figé veut dire une chaîne morte.
const ENGINE_STALL_LIMIT: Duration = Duration::from_secs(4);
/// Un tour qui arrive avec ce retard veut dire que l'ordinateur sortait de veille.
const TICK_GAP_LIMIT: Duration = Duration::from_secs(3);
/// Après une panne, le moteur est relancé de plus en plus tard, puis abandonné jusqu'au prochain réglage.
const FAILURE_RESTARTS_LIMIT: u32 = 6;
const FAILURE_BACKOFF: Duration = Duration::from_secs(1);
const FAILURE_BACKOFF_MAX: Duration = Duration::from_secs(30);
/// Silence en pleine lecture après avoir entendu : la liste des processus est relue tout de suite.
const SILENCE_RELIST_AFTER: Duration = Duration::from_millis(1500);
#[cfg(target_os = "macos")]
fn access_denied() -> bool {
    crate::capture_access::access() == crate::capture_access::Access::Denied
}

#[cfg(not(target_os = "macos"))]
fn access_denied() -> bool {
    false
}

const SILENCE_PEAK: f32 = 1e-5;
const LEVEL_FLOOR: f32 = 1e-3;

#[derive(Clone, Deserialize)]
pub struct FxBand {
    frequency: f32,
    gain: f32,
}

const fn unit() -> f32 {
    1.0
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FxRequest {
    enabled: bool,
    playing: bool,
    #[serde(default)]
    meters: bool,
    #[serde(default)]
    tempo: bool,
    #[serde(default)]
    haptics: bool,
    #[serde(default)]
    haptics_full: bool,
    #[serde(default)]
    haptics_delay: u32,
    /// Intensité réglée : 1 suit la musique telle quelle.
    #[serde(default = "unit")]
    haptics_power: f32,
    bass: f32,
    reverb: f32,
    reverb_size: f32,
    echo: f32,
    echo_time: f32,
    pan8d: f32,
    pan8d_period: f32,
    lowpass: f32,
    #[serde(default)]
    punch: f32,
    #[serde(default)]
    enhance: f32,
    #[serde(default)]
    karaoke: f32,
    #[serde(default)]
    lofi: f32,
    #[serde(default)]
    width: f32,
    #[serde(default)]
    vinyl: f32,
    #[serde(default = "unit")]
    vinyl_speed: f32,
    #[serde(default = "unit")]
    vinyl_volume: f32,
    #[serde(default)]
    normalize: f32,
    #[serde(default)]
    mono: bool,
    #[serde(default)]
    balance: f32,
    bands: Vec<FxBand>,
    #[serde(default)]
    speed_on: bool,
    #[serde(default = "unit")]
    speed: f32,
    #[serde(default = "unit")]
    speed_source: f32,
}

impl FxRequest {
    // Les valeurs viennent de la page : le moteur les borne lui-même avant de s'en servir.
    fn params(&self) -> Params {
        Params {
            bass_db: self.bass,
            reverb: self.reverb,
            reverb_size: self.reverb_size,
            echo: self.echo,
            echo_time: self.echo_time,
            pan8d: self.pan8d,
            pan8d_period: self.pan8d_period,
            lowpass: self.lowpass,
            punch: self.punch,
            enhance: self.enhance,
            karaoke: self.karaoke,
            lofi: self.lofi,
            width: self.width,
            vinyl: self.vinyl,
            vinyl_speed: self.vinyl_speed,
            vinyl_volume: self.vinyl_volume,
            normalize: self.normalize,
            mono: if self.mono { 1.0 } else { 0.0 },
            balance: self.balance,
            bands: self
                .bands
                .iter()
                .map(|band| Band { frequency: band.frequency, gain_db: band.gain })
                .collect(),
            speed_on: self.speed_on,
            speed: self.speed,
            speed_source: self.speed_source,
            playing: self.playing,
        }
    }
}

/// Étape d'un enchaînement du Mix, demandée par la page qui pilote le lecteur.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FxTransition {
    kind: String,
    factor: Option<f32>,
    beat_seconds: Option<f32>,
}

impl FxTransition {
    fn transition(&self) -> Option<Transition> {
        let kind = match self.kind.as_str() {
            "preroll" => return Some(Transition::Preroll { factor: self.factor? }),
            "seal" => return Some(Transition::Seal),
            "cancel" => return Some(Transition::Cancel),
            "blend" => TransitionKind::Blend,
            "rise" => TransitionKind::Rise,
            "sink" => TransitionKind::Sink,
            "echo" => TransitionKind::Echo,
            "brake" => TransitionKind::Brake,
            _ => return None,
        };
        Some(Transition::Cross { kind, beat_seconds: self.beat_seconds })
    }
}

enum Command {
    Configure(FxRequest),
    Transition(FxTransition),
    SourceGain(f32),
    Volume(f32),
    Plugins(Vec<audiofx::PluginSpec>),
    Spin(Spin, f32),
    Cut,
    DownloadModel,
    DeleteModel,
    ModelProgress(f32),
    ModelDownloaded(Result<PathBuf, String>),
    AskAccess,
}

/// Où en est le modèle du karaoké, de son téléchargement jusqu'au moteur.
#[derive(Clone, Copy, PartialEq)]
pub enum KaraokeState {
    /// Le modèle n'est pas sur le disque : il attend qu'on demande son téléchargement.
    Missing,
    Downloading(u8),
    DownloadFailed,
    /// Modèle présent, karaoké coupé.
    Off,
    Loading,
    /// Karaoké en marche, avec le retard du son en millisecondes.
    Ready(u32),
    Failed,
}

enum Model {
    Missing,
    Downloading,
    Ready(PathBuf),
    Failed,
}

impl KaraokeState {
    pub fn name(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Downloading(_) => "downloading",
            Self::DownloadFailed => "download_failed",
            Self::Off => "off",
            Self::Loading => "loading",
            Self::Ready(_) => "ready",
            Self::Failed => "failed",
        }
    }

    pub fn latency_ms(self) -> u32 {
        if let Self::Ready(latency) = self { latency } else { 0 }
    }

    pub fn progress(self) -> u8 {
        match self {
            Self::Downloading(progress) => progress,
            Self::Ready(_) => 100,
            _ => 0,
        }
    }
}

/// Volume auquel l'interface peut faire jouer l'app pendant la capture. Sur macOS, le partage d'écran entend l'app
/// avant la coupure du tap : jouée presque en silence, elle ne double plus la version traitée. Sur Windows, rien à faire.
#[cfg(target_os = "macos")]
pub const OFFERED_SOURCE_GAIN: f32 = SOURCE_GAIN;
#[cfg(not(target_os = "macos"))]
pub const OFFERED_SOURCE_GAIN: f32 = 1.0;

#[derive(Clone, Copy, PartialEq)]
pub enum FxState {
    Off,
    Waiting,
    Ok,
    Denied,
    Unsupported,
    Failed,
}

impl FxState {
    pub fn name(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Waiting => "waiting",
            Self::Ok => "ok",
            Self::Denied => "denied",
            Self::Unsupported => "unsupported",
            Self::Failed => "failed",
        }
    }
}

pub enum FxEvent {
    State(FxState),
    Levels([f32; METER_BANDS]),
    Tempo(Tempo),
    /// Une secousse à donner au trackpad, calée sur la musique.
    Beat(Haptic),
    /// Le son capté n'était pas atténué : la compensation est coupée, l'interface doit la redemander.
    SourceTrip,
    Karaoke(KaraokeState),
    /// Un plugin a été retiré de la rangée par le moteur : identifiant et raison.
    PluginFailed(String, String),
}

#[derive(Clone)]
pub struct AudioFx {
    commands: Sender<Command>,
    karaoke: Arc<Mutex<KaraokeState>>,
}

impl AudioFx {
    pub fn spawn(notify: impl Fn(FxEvent) + Send + 'static) -> std::io::Result<Self> {
        let (commands, inbox) = mpsc::channel();
        let karaoke = Arc::new(Mutex::new(if karaoke_model::installed().is_some() { KaraokeState::Off } else { KaraokeState::Missing }));
        thread::Builder::new()
            .name("audiofx-pilot".into())
            .spawn({
                let commands = commands.clone();
                let karaoke = Arc::clone(&karaoke);
                move || Pilot::new(notify, commands, karaoke).run(&inbox)
            })?;
        Ok(Self { commands, karaoke })
    }

    pub fn configure(&self, request: FxRequest) {
        self.send(Command::Configure(request));
    }

    pub fn transition(&self, transition: FxTransition) {
        self.send(Command::Transition(transition));
    }

    pub fn source_gain(&self, gain: f32) {
        self.send(Command::SourceGain(gain));
    }

    pub fn volume(&self, volume: f32) {
        self.send(Command::Volume(volume));
    }

    pub fn plugins(&self, specs: Vec<audiofx::PluginSpec>) {
        self.send(Command::Plugins(specs));
    }

    pub fn karaoke_state(&self) -> KaraokeState {
        *self.karaoke.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn download_karaoke(&self) {
        self.send(Command::DownloadModel);
    }

    /// Le modèle n'est supprimé que karaoké coupé : en marche, il est encore lu.
    pub fn delete_karaoke(&self) {
        self.send(Command::DeleteModel);
    }

    pub fn spin(&self, up: bool, seconds: f32) {
        self.send(Command::Spin(if up { Spin::Up } else { Spin::Down }, seconds));
    }

    /// Un autre titre ou passage est demandé : la fin de l'ancien, en réserve dans le moteur, est jetée.
    pub fn cut(&self) {
        self.send(Command::Cut);
    }

    /// Fait reposer à macOS la question de l'autorisation, puis relance la capture.
    pub fn ask_access(&self) {
        self.send(Command::AskAccess);
    }

    fn send(&self, command: Command) {
        if self.commands.send(command).is_err() {
            eprintln!("[fx] pilote du moteur audio arrêté");
        }
    }
}

struct Running {
    engine: Engine,
    pids: Vec<i32>,
    heard: bool,
    silent_since: Option<Instant>,
    checked_at: Instant,
    listed_at: Instant,
    frames_seen: u64,
    frames_moved_at: Instant,
    watched_at: Instant,
}

struct Pilot<N> {
    notify: N,
    app_pid: i32,
    request: Option<FxRequest>,
    running: Option<Running>,
    state: FxState,
    /// Après un refus ou une erreur, on n'insiste pas tant que l'interface n'a pas coupé puis redemandé le moteur.
    gave_up: bool,
    silent_starts: u32,
    /// Pannes d'affilée, et heure avant laquelle on ne relance pas.
    failures: u32,
    restart_after: Option<Instant>,
    levels_sent: bool,
    levels_at: Option<Instant>,
    groove: Groove,
    /// Secousses en attente de leur heure, quand un retard est réglé.
    pulses: VecDeque<(Instant, Pulse)>,
    /// Sur Windows, un arrêt brutal du moteur peut laisser l'app presque muette : c'est vérifié une fois qu'elle joue.
    volume_checked: bool,
    /// Volume d'écoute porté par le moteur, rendu à chaque redémarrage de la capture.
    volume: f32,
    /// Effets des plugins actifs, rendus au moteur à chaque redémarrage de la capture.
    plugins: Vec<audiofx::PluginSpec>,
    born: Instant,
    /// Le téléchargement du modèle se termine par une commande, comme si l'interface l'envoyait.
    commands: Sender<Command>,
    model: Model,
    karaoke: KaraokeState,
    /// Copie de l'état lue par la page à son chargement, sans passer par le pilote.
    shared_karaoke: Arc<Mutex<KaraokeState>>,
}

impl<N: Fn(FxEvent)> Pilot<N> {
    fn new(notify: N, commands: Sender<Command>, shared_karaoke: Arc<Mutex<KaraokeState>>) -> Self {
        let model = karaoke_model::installed().map_or(Model::Missing, Model::Ready);
        let karaoke = if matches!(model, Model::Ready(_)) { KaraokeState::Off } else { KaraokeState::Missing };
        Self {
            notify,
            app_pid: std::process::id() as i32,
            request: None,
            running: None,
            state: FxState::Off,
            gave_up: false,
            silent_starts: 0,
            failures: 0,
            restart_after: None,
            levels_sent: false,
            levels_at: None,
            groove: Groove::new(),
            pulses: VecDeque::new(),
            volume_checked: false,
            volume: 1.0,
            plugins: Vec::new(),
            born: Instant::now(),
            commands,
            model,
            karaoke,
            shared_karaoke,
        }
    }

    fn run(mut self, inbox: &Receiver<Command>) {
        loop {
            let delay = match (&self.running, self.wanted()) {
                (Some(_), _) if self.beats_wanted() => BEAT_TICK,
                (Some(_), _) if self.meters_shown() => TICK,
                (Some(_), _) => QUIET_TICK,
                (None, true) => RETRY_DELAY,
                (None, false) if self.volume_check_due() => RETRY_DELAY,
                (None, false) => IDLE_DELAY,
            };
            match inbox.recv_timeout(delay) {
                Ok(command) => {
                    self.handle(command);
                    while let Ok(newer) = inbox.try_recv() {
                        self.handle(newer);
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            self.tick();
        }
    }

    fn meters_shown(&self) -> bool {
        self.request.as_ref().is_some_and(|request| request.meters && request.playing)
    }

    fn beats_wanted(&self) -> bool {
        self.request.as_ref().is_some_and(|request| request.haptics && request.playing) && !trackpad::following()
    }

    fn volume_check_due(&self) -> bool {
        !self.volume_checked && self.request.as_ref().is_some_and(|request| request.playing)
    }

    fn wanted(&self) -> bool {
        !self.gave_up && self.request.as_ref().is_some_and(|request| request.enabled)
    }

    fn set_state(&mut self, state: FxState) {
        if state != self.state {
            self.state = state;
            println!("[fx] moteur audio : {} (t={} ms)", state.name(), self.born.elapsed().as_millis());
            (self.notify)(FxEvent::State(state));
        }
    }

    fn handle(&mut self, command: Command) {
        match command {
            Command::Configure(request) => self.apply(request),
            Command::AskAccess => {
                #[cfg(target_os = "macos")]
                crate::capture_access::ask_again();
                self.stop();
                self.gave_up = false;
                self.silent_starts = 0;
                self.set_state(FxState::Off);
            }
            Command::SourceGain(gain) => {
                if let Some(running) = &self.running {
                    running.engine.set_source_gain(gain);
                }
            }
            Command::Plugins(specs) => {
                if let Some(running) = &self.running {
                    running.engine.set_plugins(specs.clone());
                }
                self.plugins = specs;
            }
            Command::Volume(volume) => {
                self.volume = volume;
                if let Some(running) = &self.running {
                    running.engine.set_volume(volume);
                }
            }
            Command::DownloadModel => {
                if matches!(self.model, Model::Missing | Model::Failed) {
                    self.fetch_model();
                }
            }
            Command::DeleteModel => {
                if self.karaoke_wanted() || matches!(self.model, Model::Downloading) {
                    println!("[karaoké] modèle en service : suppression refusée");
                } else {
                    if let Some(running) = &self.running {
                        running.engine.set_karaoke_model(None);
                    }
                    karaoke_model::remove();
                    self.model = Model::Missing;
                    self.report_karaoke(KaraokeState::Missing);
                    println!("[karaoké] modèle supprimé");
                }
            }
            Command::ModelProgress(progress) => {
                if matches!(self.model, Model::Downloading) {
                    self.report_karaoke(KaraokeState::Downloading((progress * 100.0) as u8));
                }
            }
            Command::ModelDownloaded(Ok(path)) => {
                println!("[karaoké] modèle téléchargé");
                self.model = Model::Ready(path);
            }
            Command::ModelDownloaded(Err(error)) => {
                eprintln!("[karaoké] téléchargement du modèle impossible : {error}");
                self.model = Model::Failed;
            }
            Command::Spin(spin, seconds) => {
                let label = if spin == Spin::Up { "démarrage" } else { "freinage" };
                match &self.running {
                    Some(running) => {
                        eprintln!("[fx] platine : {label} ({seconds:.1} s)");
                        running.engine.spin(spin, seconds);
                    }
                    None => eprintln!("[fx] platine : {label} ignoré, moteur arrêté"),
                }
            }
            Command::Cut => {
                if let Some(running) = &self.running {
                    running.engine.expect_cut();
                }
            }
            // Sans moteur en marche, il n'y a rien à superposer : la page retombe sur un fondu simple.
            Command::Transition(request) => {
                if let (Some(running), Some(transition)) = (&self.running, request.transition()) {
                    running.engine.start_transition(transition);
                }
            }
        }
    }

    fn apply(&mut self, request: FxRequest) {
        if !request.enabled {
            self.stop();
            self.gave_up = false;
            self.silent_starts = 0;
            self.failures = 0;
            self.restart_after = None;
            self.set_state(FxState::Off);
        } else if let Some(running) = &self.running {
            running.engine.set_params(request.params());
            running.engine.set_tempo_tracking(request.tempo);
        } else if self.state == FxState::Failed && request.playing && !self.request.as_ref().is_some_and(|before| before.playing) {
            // La sortie perdue a pu revenir depuis : relancer la lecture suffit à redonner sa chance au moteur.
            self.gave_up = false;
            self.failures = 0;
            self.restart_after = None;
        }
        self.request = Some(request);
    }

    fn stop(&mut self) {
        self.running = None;
        if self.levels_sent {
            self.levels_sent = false;
            (self.notify)(FxEvent::Levels([0.0; METER_BANDS]));
        }
    }

    fn give_up(&mut self, state: FxState) {
        self.stop();
        self.gave_up = true;
        self.set_state(state);
    }

    fn karaoke_wanted(&self) -> bool {
        self.request.as_ref().is_some_and(|request| request.enabled && request.karaoke > 0.0)
    }

    fn report_karaoke(&mut self, state: KaraokeState) {
        if state != self.karaoke {
            self.karaoke = state;
            *self.shared_karaoke.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = state;
            (self.notify)(FxEvent::Karaoke(state));
        }
    }

    fn fetch_model(&mut self) {
        if let Some(path) = karaoke_model::installed() {
            self.model = Model::Ready(path);
            return;
        }
        self.model = Model::Downloading;
        self.report_karaoke(KaraokeState::Downloading(0));
        let commands = self.commands.clone();
        let started = thread::Builder::new().name("karaoke-download".into()).spawn(move || {
            let result = karaoke_model::download(|progress| {
                let _ = commands.send(Command::ModelProgress(progress));
            });
            let _ = commands.send(Command::ModelDownloaded(result));
        });
        if let Err(error) = started {
            eprintln!("[karaoké] {error}");
            self.model = Model::Failed;
        }
    }

    /// Le modèle n'occupe le processeur et la mémoire que pendant que le karaoké est demandé.
    /// Il n'est jamais téléchargé sans qu'on le demande : sans lui, le karaoké attend.
    fn drive_karaoke(&mut self) {
        let wanted = self.karaoke_wanted();
        if !wanted && let Some(running) = &self.running {
            running.engine.set_karaoke_model(None);
        }
        let state = match (&self.model, &self.running) {
            (Model::Downloading, _) => return,
            (Model::Missing, _) => KaraokeState::Missing,
            (Model::Failed, _) => KaraokeState::DownloadFailed,
            (Model::Ready(_), _) if !wanted => KaraokeState::Off,
            (Model::Ready(_), None) => KaraokeState::Loading,
            (Model::Ready(path), Some(running)) => {
                // Un séparateur en échec n'est pas relancé en boucle : il attend la prochaine activation.
                if self.karaoke != KaraokeState::Failed {
                    running.engine.set_karaoke_model(Some(path));
                }
                match running.engine.karaoke_status() {
                    // Arrondi : le retard bouge un peu à chaque relevé, la page n'a besoin que de son ordre de grandeur.
                    KaraokeStatus::Ready => KaraokeState::Ready(running.engine.karaoke_latency_ms() / LATENCY_STEP_MS * LATENCY_STEP_MS),
                    KaraokeStatus::Failed => KaraokeState::Failed,
                    KaraokeStatus::Off | KaraokeStatus::Loading => KaraokeState::Loading,
                }
            }
        };
        self.report_karaoke(state);
    }

    fn tick(&mut self) {
        self.drive_karaoke();
        if self.running.is_some() {
            self.watch();
        } else if self.wanted() && self.restart_after.is_none_or(|at| Instant::now() >= at) {
            self.start();
        } else if self.volume_check_due() {
            self.volume_checked = restore_app_volume(self.app_pid);
        }
    }

    fn start(&mut self) {
        // Refusée, l'autorisation donnerait un tap muet qui coupe aussi le son de l'app : on joue sans traitement.
        if access_denied() {
            self.give_up(FxState::Denied);
            return;
        }
        let Some(request) = &self.request else { return };
        let pids = find_audio_pids(self.app_pid);
        if pids.is_empty() {
            self.set_state(FxState::Waiting);
            return;
        }
        match Engine::start(&pids, request.params()) {
            Ok(engine) => {
                engine.set_tempo_tracking(request.tempo);
                engine.set_volume(self.volume);
                if !self.plugins.is_empty() {
                    engine.set_plugins(self.plugins.clone());
                }
                let now = Instant::now();
                println!("[fx] capture lancée sur {pids:?} (t={} ms)", self.born.elapsed().as_millis());
                self.running = Some(Running {
                    engine,
                    pids,
                    heard: false,
                    silent_since: None,
                    checked_at: now,
                    listed_at: now,
                    frames_seen: 0,
                    frames_moved_at: now,
                    watched_at: now,
                });
                // « ok » n'est annoncé qu'une fois du son réellement capté (cf. `watch`).
                self.set_state(FxState::Waiting);
            }
            Err(EngineError::NoAudioProcess) => self.set_state(FxState::Waiting),
            Err(EngineError::PermissionDenied) => self.give_up(FxState::Denied),
            Err(EngineError::Unsupported(reason)) => {
                eprintln!("[fx] {reason}");
                self.give_up(FxState::Unsupported);
            }
            #[cfg_attr(not(any(target_os = "macos", windows)), allow(unreachable_patterns))]
            Err(error) => self.failed(&error),
        }
    }

    /// Une panne n'est pas définitive : sortie Bluetooth lente, veille, processus audio recréé. On relance, de plus en plus tard.
    fn failed(&mut self, error: &EngineError) {
        self.failures += 1;
        if self.failures > FAILURE_RESTARTS_LIMIT {
            eprintln!("[fx] {error} : abandon après {FAILURE_RESTARTS_LIMIT} relances");
            self.give_up(FxState::Failed);
            return;
        }
        let delay = FAILURE_BACKOFF.saturating_mul(1 << (self.failures - 1)).min(FAILURE_BACKOFF_MAX);
        eprintln!("[fx] {error} : relance dans {} s ({}/{FAILURE_RESTARTS_LIMIT})", delay.as_secs(), self.failures);
        self.stop();
        self.restart_after = Some(Instant::now() + delay);
        self.set_state(FxState::Waiting);
    }

    fn watch(&mut self) {
        let playing = self.request.as_ref().is_some_and(|request| request.playing);
        let Some(running) = &mut self.running else { return };
        let now = Instant::now();
        let stats = running.engine.stats();
        let levels = running.engine.levels();

        if stats.input_peak > SILENCE_PEAK {
            running.heard = true;
            running.silent_since = None;
        } else if playing {
            running.silent_since.get_or_insert(now);
        } else {
            running.silent_since = None;
        }
        // Après une veille, le compteur n'a pas pu avancer : on repart de maintenant.
        if now.duration_since(running.watched_at) > TICK_GAP_LIMIT || !playing || stats.frames_processed != running.frames_seen {
            running.frames_seen = stats.frames_processed;
            running.frames_moved_at = now;
        }
        running.watched_at = now;
        let stalled = now.duration_since(running.frames_moved_at) > ENGINE_STALL_LIMIT;
        let heard = running.heard;
        let silent_too_long = !heard && running.silent_since.is_some_and(|since| now.duration_since(since) > SILENCE_LIMIT);
        let silent_while_heard = heard && running.silent_since.is_some_and(|since| now.duration_since(since) > SILENCE_RELIST_AFTER);
        let check_due = now.duration_since(running.checked_at) > PROCESS_CHECK_DELAY;
        let mut failure = None;
        let mut moved = false;
        let tempo = if check_due && playing { running.engine.tempo() } else { None };
        if check_due {
            running.checked_at = now;
            failure = running.engine.failure();
            // WebKit recrée son processus audio après un rechargement ou un plantage : l'ancien tap n'entend plus rien.
            // En pause rien ne peut avoir bougé d'utile : la liste des processus n'est relue qu'en lecture.
            // Relire tous les processus coûte : toutes les 10 s suffisent, sauf si la capture n'entend plus rien.
            let relist = (!heard && running.silent_since.is_some()) || silent_while_heard || now.duration_since(running.listed_at) > PIDS_RELIST_DELAY;
            if playing && relist {
                running.listed_at = now;
                let mut current = find_audio_pids(self.app_pid);
                current.sort_unstable();
                let mut known = running.pids.clone();
                known.sort_unstable();
                moved = !current.is_empty() && current != known;
            }
        }

        for (id, reason) in running.engine.take_plugin_failures() {
            eprintln!("[plugins] {id} retiré : {reason}");
            (self.notify)(FxEvent::PluginFailed(id, reason));
        }
        if running.engine.take_source_trip() {
            println!("[fx] son de l'app non atténué : compensation coupée");
            (self.notify)(FxEvent::SourceTrip);
        }
        if let Some(error) = failure {
            self.failed(&error);
        } else if stalled {
            println!("[fx] moteur figé en pleine lecture, relance (t={} ms)", self.born.elapsed().as_millis());
            self.stop();
            self.set_state(FxState::Waiting);
        } else if (check_due || silent_too_long) && access_denied() {
            println!("[fx] autorisation refusée : lecture sans traitement");
            self.give_up(FxState::Denied);
        } else if silent_too_long && !(cfg!(windows) && self.silent_starts >= SILENT_STARTS_LIMIT) {
            self.silent_starts += 1;
            if self.silent_starts >= SILENT_STARTS_LIMIT {
                // Windows ne demande aucune autorisation : ce silence vient du volume à zéro, et le moteur attend le son.
                if cfg!(windows) {
                    println!("[fx] rien à capter, volume sans doute à zéro : le moteur attend");
                } else {
                    self.give_up(FxState::Denied);
                }
            } else {
                println!("[fx] capture muette, relance (t={} ms)", self.born.elapsed().as_millis());
                self.stop();
                self.set_state(FxState::Waiting);
            }
        } else if moved {
            println!("[fx] processus audio changé, relance (t={} ms)", self.born.elapsed().as_millis());
            self.stop();
            self.set_state(FxState::Waiting);
        } else {
            if heard {
                self.silent_starts = 0;
                self.failures = 0;
                self.set_state(FxState::Ok);
            }
            if let Some(tempo) = tempo {
                (self.notify)(FxEvent::Tempo(tempo));
            }
            if self.beats_wanted() {
                let full = self.request.as_ref().is_some_and(|request| request.haptics_full);
                let delay = self.request.as_ref().map_or(0, |request| request.haptics_delay.min(BEAT_DELAY_MAX_MS));
                if let Some(pulse) = self.groove.feed(levels, now, full) {
                    self.pulses.push_back((now + Duration::from_millis(u64::from(delay)), pulse));
                }
            } else {
                self.pulses.clear();
            }
            while self.pulses.front().is_some_and(|(due, _)| *due <= now) {
                let Some((_, pulse)) = self.pulses.pop_front() else { break };
                let power = self.request.as_ref().map_or(1.0, |request| if request.haptics_power.is_finite() { request.haptics_power.clamp(0.0, BEAT_POWER_MAX) } else { 1.0 });
                let (tones, level) = pulse.tones(power);
                if haptic::play_tones(&tones, level) {
                    continue;
                }
                // Moteur sans vibration sur mesure : secousse standard, donnée d'ici ou à défaut par l'interface.
                if let Some(kind) = pulse.nearest()
                    && !haptic::pulse_direct(kind)
                {
                    (self.notify)(FxEvent::Beat(kind));
                }
            }
            let shown = self.request.as_ref().is_some_and(|request| request.meters);
            let audible = shown && levels.iter().any(|level| *level > LEVEL_FLOOR);
            // Les battements sont relus toutes les 10 ms ; les jauges, elles, n'ont pas besoin de plus de 20 images par seconde.
            let due = self.levels_at.is_none_or(|at| now.duration_since(at) >= TICK);
            if (audible || self.levels_sent) && due {
                self.levels_at = Some(now);
                self.levels_sent = audible;
                (self.notify)(FxEvent::Levels(if audible { levels } else { [0.0; METER_BANDS] }));
            }
        }
    }
}
