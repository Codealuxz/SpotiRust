//! Pilote le moteur d'effets : démarrage à la demande, suivi du processus audio de la vue web,
//! niveaux pour les jauges de l'interface.

use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

use audiofx::{Band, Engine, EngineError, METER_BANDS, Params, Tempo, Transition, TransitionKind, find_audio_pids, restore_app_volume};
use serde::Deserialize;

const TICK: Duration = Duration::from_millis(50);
// Sans jauges à l'écran ou en pause, le pilote ne fait que surveiller la capture.
const QUIET_TICK: Duration = Duration::from_millis(500);
const RETRY_DELAY: Duration = Duration::from_secs(1);
const IDLE_DELAY: Duration = Duration::from_secs(3600);
const PROCESS_CHECK_DELAY: Duration = Duration::from_secs(2);
/// Un tap sans autorisation ne renvoie que du silence : passé ce délai en lecture, on relance.
const SILENCE_LIMIT: Duration = Duration::from_secs(5);
/// Laisse le temps de répondre à la demande d'autorisation de macOS avant d'abandonner.
const SILENT_STARTS_LIMIT: u32 = 8;
const SILENCE_PEAK: f32 = 1e-5;
const LEVEL_FLOOR: f32 = 1e-3;

#[derive(Clone, Deserialize)]
pub struct FxBand {
    frequency: f32,
    gain: f32,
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
    bass: f32,
    reverb: f32,
    reverb_size: f32,
    echo: f32,
    echo_time: f32,
    pan8d: f32,
    pan8d_period: f32,
    lowpass: f32,
    bands: Vec<FxBand>,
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
            bands: self
                .bands
                .iter()
                .map(|band| Band { frequency: band.frequency, gain_db: band.gain })
                .collect(),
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
}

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
}

#[derive(Clone)]
pub struct AudioFx {
    commands: Sender<Command>,
}

impl AudioFx {
    pub fn spawn(notify: impl Fn(FxEvent) + Send + 'static) -> std::io::Result<Self> {
        let (commands, inbox) = mpsc::channel();
        thread::Builder::new()
            .name("audiofx-pilot".into())
            .spawn(move || Pilot::new(notify).run(&inbox))?;
        Ok(Self { commands })
    }

    pub fn configure(&self, request: FxRequest) {
        self.send(Command::Configure(request));
    }

    pub fn transition(&self, transition: FxTransition) {
        self.send(Command::Transition(transition));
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
    levels_sent: bool,
    /// Sur Windows, un arrêt brutal du moteur peut laisser l'app presque muette : c'est vérifié une fois qu'elle joue.
    volume_checked: bool,
    born: Instant,
}

impl<N: Fn(FxEvent)> Pilot<N> {
    fn new(notify: N) -> Self {
        Self {
            notify,
            app_pid: std::process::id() as i32,
            request: None,
            running: None,
            state: FxState::Off,
            gave_up: false,
            silent_starts: 0,
            levels_sent: false,
            volume_checked: false,
            born: Instant::now(),
        }
    }

    fn run(mut self, inbox: &Receiver<Command>) {
        loop {
            let delay = match (&self.running, self.wanted()) {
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
            self.set_state(FxState::Off);
        } else if let Some(running) = &self.running {
            running.engine.set_params(request.params());
            running.engine.set_tempo_tracking(request.tempo);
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

    fn tick(&mut self) {
        if self.running.is_some() {
            self.watch();
        } else if self.wanted() {
            self.start();
        } else if self.volume_check_due() {
            self.volume_checked = restore_app_volume(self.app_pid);
        }
    }

    fn start(&mut self) {
        let Some(request) = &self.request else { return };
        let pids = find_audio_pids(self.app_pid);
        if pids.is_empty() {
            self.set_state(FxState::Waiting);
            return;
        }
        match Engine::start(&pids, request.params()) {
            Ok(engine) => {
                engine.set_tempo_tracking(request.tempo);
                let now = Instant::now();
                println!("[fx] capture lancée sur {pids:?} (t={} ms)", self.born.elapsed().as_millis());
                self.running = Some(Running { engine, pids, heard: false, silent_since: None, checked_at: now });
                // « ok » n'est annoncé qu'une fois du son réellement capté (cf. `watch`).
                self.set_state(FxState::Waiting);
            }
            Err(EngineError::NoAudioProcess) => self.set_state(FxState::Waiting),
            Err(EngineError::PermissionDenied) => self.give_up(FxState::Denied),
            Err(EngineError::Unsupported(reason)) => {
                eprintln!("[fx] {reason}");
                self.give_up(FxState::Unsupported);
            }
            Err(error) => {
                eprintln!("[fx] {error}");
                self.give_up(FxState::Failed);
            }
        }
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
        } else if playing && !running.heard {
            running.silent_since.get_or_insert(now);
        }
        let heard = running.heard;
        let silent_too_long = running.silent_since.is_some_and(|since| now.duration_since(since) > SILENCE_LIMIT);
        let check_due = now.duration_since(running.checked_at) > PROCESS_CHECK_DELAY;
        let mut failure = None;
        let mut moved = false;
        let tempo = if check_due && playing { running.engine.tempo() } else { None };
        if check_due {
            running.checked_at = now;
            failure = running.engine.failure();
            // WebKit recrée son processus audio après un rechargement ou un plantage : l'ancien tap n'entend plus rien.
            // En pause rien ne peut avoir bougé d'utile : la liste des processus n'est relue qu'en lecture.
            if playing {
                let mut current = find_audio_pids(self.app_pid);
                current.sort_unstable();
                let mut known = running.pids.clone();
                known.sort_unstable();
                moved = !current.is_empty() && current != known;
            }
        }

        if let Some(error) = failure {
            eprintln!("[fx] {error}");
            self.give_up(FxState::Failed);
        } else if silent_too_long {
            self.silent_starts += 1;
            if self.silent_starts >= SILENT_STARTS_LIMIT {
                self.give_up(FxState::Denied);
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
                self.set_state(FxState::Ok);
            }
            if let Some(tempo) = tempo {
                (self.notify)(FxEvent::Tempo(tempo));
            }
            let shown = self.request.as_ref().is_some_and(|request| request.meters);
            let audible = shown && levels.iter().any(|level| *level > LEVEL_FLOOR);
            if audible || self.levels_sent {
                self.levels_sent = audible;
                (self.notify)(FxEvent::Levels(if audible { levels } else { [0.0; METER_BANDS] }));
            }
        }
    }
}
