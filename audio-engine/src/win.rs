//! Windows : le son de l'app est capté par WASAPI (« process loopback ») et rejoué traité sur la sortie par défaut.
//!
//! Windows n'a pas de tap qui coupe le son d'origine. Le moteur baisse donc le volume de l'app dans le
//! mélangeur de Windows et rejoue lui-même ce qu'il capte. Selon le système, la capture est prise avant ou
//! après ce volume : le moteur le mesure au démarrage, puis compense.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use wasapi::{AudioCaptureClient, AudioClient, AudioRenderClient, Device, DeviceEnumerator, Direction, Handle, SampleType, StreamMode, WaveFormat};
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::{AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2, ISimpleAudioVolume};
use windows::Win32::System::Com::CLSCTX_ALL;
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
use windows::core::Interface;

use crate::EngineError;
use crate::engine::{Chain, Shared, lock};
use crate::takeover::{ATTENUATION, Output, Takeover, playing_output};

/// Processus navigateur de WebView2 : c'est lui, avec ses enfants, qui rend le son de la page.
const WEBVIEW_PROCESS: &str = "msedgewebview2.exe";
const CHANNELS: usize = 2;
const FRAME_BYTES: usize = CHANNELS * size_of::<f32>();
const HNS_PER_MS: i64 = 10_000;
const RENDER_BUFFER_MS: i64 = 100;
/// Avance prise sur la sortie pour absorber l'irrégularité des paquets captés.
const CUSHION_MS: u32 = 15;
/// Au-delà, le retard s'entendrait : les paquets en trop sont abandonnés.
const MAX_QUEUED_MS: u32 = 70;
const ACTIVE_WAIT_MS: u32 = 20;
const IDLE_WAIT_MS: u32 = 200;
/// Attentes sans paquet avant de faire sonner seules les queues d'écho et de réverbération.
const TAIL_AFTER_WAITS: u32 = 3;
const HOUSEKEEPING: Duration = Duration::from_secs(1);
/// Relire tous les processus depuis le fil audio coûte : le volume de l'app n'est surveillé que toutes les 5 s.
const VOLUME_WATCH: Duration = Duration::from_secs(5);
/// Tant que la session de l'app n'est pas trouvée, le moteur ne peut pas reprendre son son : il la cherche chaque seconde.
/// Même rythme juste après un changement de sortie ou une reprise du son, quand l'app a pu changer de sortie.
const VOLUME_SEARCH: Duration = Duration::from_secs(1);
const OUTPUT_HURRY: Duration = Duration::from_secs(3);
/// L'app rouvre son flux en changeant de sortie : ce trou dans le son capté le signale.
const STREAM_GAP_MS: u32 = 50;
const REBUILD_DELAY: Duration = Duration::from_millis(400);
const STOP_POLL: Duration = Duration::from_millis(100);

/// Un volume aussi bas ne vient pas de l'utilisateur : c'est le reste d'un arrêt brutal du moteur.
const LEFTOVER_CEILING: f32 = ATTENUATION * 1.5;
const VOLUME_TOLERANCE: f32 = 1e-4;
/// La capture d'une app a déjà marché : ce Windows la connaît, un refus plus tard n'est qu'une panne passagère
/// (service audio relancé par VoiceMeeter, pilote en cours de changement).
static LOOPBACK_WORKS: AtomicBool = AtomicBool::new(false);

fn failed(call: &'static str) -> impl Fn(wasapi::WasapiError) -> EngineError {
    move |error| EngineError::Wasapi { call, detail: error.to_string() }
}

/// COM ouvert pour le fil courant ; à déclarer avant tout objet audio pour être refermé après eux.
struct Com;

impl Com {
    fn enter() -> Self {
        // Un fil déjà initialisé répond S_FALSE : le compte d'appels reste équilibré par `Drop`.
        let _ = wasapi::initialize_mta();
        Self
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        // SAFETY: équilibre l'initialisation de `enter`, une fois les objets COM du fil libérés.
        unsafe { wasapi::deinitialize() };
    }
}

struct Process {
    pid: u32,
    parent: u32,
    name: String,
}

fn processes() -> Vec<Process> {
    let mut list = Vec::new();
    // SAFETY: l'instantané est un handle valide jusqu'à `CloseHandle` ; `entry` annonce sa taille comme l'API l'exige.
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return list };
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
        while more {
            let length = entry.szExeFile.iter().position(|unit| *unit == 0).unwrap_or(entry.szExeFile.len());
            list.push(Process {
                pid: entry.th32ProcessID,
                parent: entry.th32ParentProcessID,
                name: String::from_utf16_lossy(&entry.szExeFile[..length]),
            });
            more = Process32NextW(snapshot, &mut entry).is_ok();
        }
        // Un échec ici ne laisse qu'un handle ouvert jusqu'à la fin du processus.
        let _ = CloseHandle(snapshot);
    }
    list
}

fn descendants(all: &[Process], root: u32) -> HashSet<u32> {
    let mut tree = HashSet::from([root]);
    loop {
        let before = tree.len();
        let children: Vec<u32> = all.iter().filter(|process| tree.contains(&process.parent)).map(|process| process.pid).collect();
        tree.extend(children);
        if tree.len() == before {
            return tree;
        }
    }
}

/// Processus à capter pour l'app `app_pid` : le navigateur WebView2 qu'elle a lancé. Ses enfants suivent avec lui.
pub fn find_audio_pids(app_pid: i32) -> Vec<i32> {
    processes()
        .iter()
        .filter(|process| process.parent == app_pid as u32 && process.name.eq_ignore_ascii_case(WEBVIEW_PROCESS))
        .map(|process| process.pid as i32)
        .collect()
}

// Crête sous laquelle une session est tenue pour muette (bruit de fond, son coupé dans l'app).
const OTHER_AUDIO_PEAK: f32 = 0.01;

/// Autres programmes qui font du son en ce moment sur la sortie par défaut (PID, nom, sortie active, micro actif),
/// hors l'app `app_pid` et ses enfants. Le micro n'est pas suivi ici : toujours `false`.
pub fn other_audio_playing(app_pid: i32) -> Option<Vec<(i32, String, bool, bool)>> {
    let _com = Com::enter();
    let all = processes();
    let own = descendants(&all, app_pid as u32);
    let device = DeviceEnumerator::new().ok()?.get_default_device(Direction::Render).ok()?;
    let mut names = Vec::new();
    // SAFETY: appels COM ordinaires sur un périphérique valide, depuis un fil où COM est ouvert.
    unsafe {
        let manager = device.as_immdevice().Activate::<IAudioSessionManager2>(CLSCTX_ALL, None).ok()?;
        let sessions = manager.GetSessionEnumerator().ok()?;
        for index in 0..sessions.GetCount().unwrap_or(0) {
            let Ok(session) = sessions.GetSession(index) else { continue };
            let Ok(control) = session.cast::<IAudioSessionControl2>() else { continue };
            // S_OK (0) signale la session des sons du système.
            if control.IsSystemSoundsSession().0 == 0 {
                continue;
            }
            let Ok(pid) = control.GetProcessId() else { continue };
            if pid == 0 || own.contains(&pid) {
                continue;
            }
            let peak = session.cast::<IAudioMeterInformation>().and_then(|meter| meter.GetPeakValue()).unwrap_or(0.0);
            if peak > OTHER_AUDIO_PEAK {
                let name = all.iter().find(|process| process.pid == pid).map(|process| process.name.clone()).unwrap_or_default();
                names.push((pid as i32, name, true, false));
            }
        }
    }
    Some(names)
}

fn render_devices(enumerator: &DeviceEnumerator) -> Vec<Device> {
    let Ok(collection) = enumerator.get_device_collection(Direction::Render) else { return Vec::new() };
    (&collection).into_iter().filter_map(Result::ok).collect()
}

fn default_device_id(enumerator: &DeviceEnumerator) -> Option<String> {
    enumerator.get_default_device(Direction::Render).and_then(|device| device.get_id()).ok()
}

/// Sortie où l'app joue vraiment : avec VoiceMeeter ou un réglage « sortie par app » de Windows, ce n'est pas
/// forcément la sortie par défaut. `current` : identifiant de la sortie où le moteur joue déjà.
fn app_device(enumerator: &DeviceEnumerator, tree: &HashSet<u32>, current: Option<&str>) -> Option<Device> {
    let default = default_device_id(enumerator);
    let mut devices = render_devices(enumerator);
    let outputs: Vec<Output> = devices
        .iter()
        .map(|device| {
            let id = device.get_id().ok();
            let (active, audible) = app_playback(device, tree);
            Output { audible, active, current: id.is_some() && id.as_deref() == current, default: id.is_some() && id == default }
        })
        .collect();
    playing_output(&outputs).map(|index| devices.swap_remove(index))
}

/// Un flux d'un processus de `tree` est-il en lecture sur `device`, et du son en sort-il ?
fn app_playback(device: &Device, tree: &HashSet<u32>) -> (bool, bool) {
    let (mut active, mut audible) = (false, false);
    // SAFETY: appels COM ordinaires sur un périphérique valide, depuis un fil où COM est ouvert.
    unsafe {
        let Ok(manager) = device.as_immdevice().Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { return (false, false) };
        let Ok(sessions) = manager.GetSessionEnumerator() else { return (false, false) };
        for index in 0..sessions.GetCount().unwrap_or(0) {
            let Ok(session) = sessions.GetSession(index) else { continue };
            let Ok(control) = session.cast::<IAudioSessionControl2>() else { continue };
            if !control.GetProcessId().is_ok_and(|pid| tree.contains(&pid)) || !session.GetState().is_ok_and(|state| state == AudioSessionStateActive) {
                continue;
            }
            active = true;
            audible |= session.cast::<IAudioMeterInformation>().and_then(|meter| meter.GetPeakValue()).is_ok_and(|peak| peak > 0.0);
        }
    }
    (active, audible)
}

/// Réglages de volume, dans le mélangeur de Windows, des sessions audio ouvertes par les processus de `tree`.
fn session_volumes(device: &Device, tree: &HashSet<u32>) -> Vec<ISimpleAudioVolume> {
    let mut volumes = Vec::new();
    // SAFETY: appels COM ordinaires sur un périphérique valide, depuis un fil où COM est ouvert.
    unsafe {
        let Ok(manager) = device.as_immdevice().Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { return volumes };
        let Ok(sessions) = manager.GetSessionEnumerator() else { return volumes };
        for index in 0..sessions.GetCount().unwrap_or(0) {
            let Ok(session) = sessions.GetSession(index) else { continue };
            let owner = session.cast::<IAudioSessionControl2>().and_then(|control| control.GetProcessId());
            if owner.is_ok_and(|pid| tree.contains(&pid))
                && let Ok(volume) = session.cast::<ISimpleAudioVolume>()
            {
                volumes.push(volume);
            }
        }
    }
    volumes
}

fn read_volume(volume: &ISimpleAudioVolume) -> Option<f32> {
    // SAFETY: lecture COM sans autre effet.
    unsafe { volume.GetMasterVolume().ok() }
}

fn write_volume(volume: &ISimpleAudioVolume, level: f32) {
    if read_volume(volume).is_some_and(|current| (current - level).abs() <= VOLUME_TOLERANCE) {
        return;
    }
    // SAFETY: le contexte d'événement est facultatif, un pointeur nul est accepté.
    // Une session fermée entre-temps refuse l'appel : elle n'a alors plus de son à régler.
    let _ = unsafe { volume.SetMasterVolume(level, std::ptr::null()) };
}

/// Après un arrêt brutal du moteur, l'app peut être restée presque muette dans le mélangeur : son volume est remis.
/// Renvoie `false` tant que l'app n'a ouvert aucune session audio, donc tant qu'il n'y a rien à vérifier.
pub fn restore_app_volume(app_pid: i32) -> bool {
    let _com = Com::enter();
    let Ok(enumerator) = DeviceEnumerator::new() else { return false };
    let mut tree = descendants(&processes(), app_pid as u32);
    // La session du moteur lui-même n'est jamais baissée.
    tree.remove(&(app_pid as u32));
    // Toutes les sorties : une app restée muette sur une autre sortie que celle par défaut le resterait sinon pour de bon.
    let volumes: Vec<_> = render_devices(&enumerator).iter().flat_map(|device| session_volumes(device, &tree)).collect();
    for volume in &volumes {
        if read_volume(volume).is_some_and(|level| level <= LEFTOVER_CEILING) {
            write_volume(volume, 1.0);
        }
    }
    !volumes.is_empty()
}

pub(crate) struct Backend {
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl Backend {
    pub(crate) fn start(pids: &[i32], shared: &Arc<Shared>) -> Result<Self, EngineError> {
        let pid = *pids.first().ok_or(EngineError::NoAudioProcess)? as u32;
        let stop = Arc::new(AtomicBool::new(false));
        let (ready, outcome) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("audiofx-wasapi".into())
            .spawn({
                let (shared, stop) = (Arc::clone(shared), Arc::clone(&stop));
                move || run(pid, &shared, &stop, &ready)
            })
            .map_err(|error| EngineError::Unsupported(format!("fil audio impossible à lancer : {error}")))?;
        // Les objets WASAPI restent sur leur fil : seul le résultat de l'ouverture revient ici.
        match outcome.recv() {
            Ok(Ok(())) => Ok(Self { stop, worker: Some(worker) }),
            Ok(Err(error)) => Err(error),
            Err(_) => Err(EngineError::Unsupported("le fil audio s'est arrêté avant d'ouvrir la capture".into())),
        }
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            // Une panique du fil a déjà libéré la session, donc rendu son volume à l'app.
            let _ = worker.join();
        }
    }
}

fn run(pid: u32, shared: &Arc<Shared>, stop: &AtomicBool, ready: &mpsc::SyncSender<Result<(), EngineError>>) {
    let _com = Com::enter();
    let opened = Session::open(pid, shared);
    // Le moteur attend ce résultat : s'il n'écoute plus, il a déjà été abandonné.
    let _ = ready.send(opened.as_ref().map(|_| ()).map_err(Clone::clone));
    let Ok(mut session) = opened else { return };

    while !stop.load(Ordering::Acquire) {
        match session.pump() {
            Ok(Pump::Continue) => {}
            // La sortie par défaut a changé, ou un flux a été invalidé : toute la chaîne est reconstruite.
            outcome => {
                if let Err(error) = &outcome {
                    eprintln!("[fx] {error}");
                }
                drop(session);
                thread::sleep(REBUILD_DELAY);
                match Session::open(pid, shared) {
                    Ok(rebuilt) => {
                        shared.rebuilds.fetch_add(1, Ordering::Relaxed);
                        session = rebuilt;
                    }
                    Err(error) => {
                        // Sans session, l'app joue son son normal ; le pilote lit cette erreur et arrête le moteur.
                        *lock(&shared.failure) = Some(error);
                        while !stop.load(Ordering::Acquire) {
                            thread::sleep(STOP_POLL);
                        }
                        return;
                    }
                }
            }
        }
    }
}

enum Pump {
    Continue,
    OutputChanged,
}

struct AppVolume {
    controls: Vec<ISimpleAudioVolume>,
    /// Volume choisi par l'utilisateur pour l'app, rendu à l'arrêt et appliqué au son traité.
    original: f32,
}

/// Chaîne WASAPI complète. Tout vit sur le fil qui l'a ouverte.
struct Session {
    pid: u32,
    enumerator: DeviceEnumerator,
    device: Device,
    device_id: String,
    render: AudioClient,
    render_client: AudioRenderClient,
    capture: AudioClient,
    capture_client: AudioCaptureClient,
    packets: Handle,
    chain: Chain,
    sample_rate: u32,
    buffer_frames: u32,
    input: Vec<u8>,
    output: Vec<u8>,
    volume: Option<AppVolume>,
    takeover: Takeover,
    quiet_waits: u32,
    silent_frames: u32,
    default_id: Option<String>,
    /// Sortie par défaut à l'ouverture : sinon, l'app joue sur une sortie choisie pour elle seule.
    on_default: bool,
    checked_at: Instant,
    volume_watched_at: Instant,
    hurry_until: Instant,
}

impl Session {
    fn open(pid: u32, shared: &Arc<Shared>) -> Result<Self, EngineError> {
        let enumerator = DeviceEnumerator::new().map_err(failed("énumération des sorties"))?;
        let device = match app_device(&enumerator, &descendants(&processes(), pid), None) {
            Some(device) => device,
            None => enumerator.get_default_device(Direction::Render).map_err(failed("sortie par défaut"))?,
        };
        let device_id = device.get_id().map_err(failed("identifiant de la sortie"))?;
        let mut render = device.get_iaudioclient().map_err(failed("ouverture de la sortie"))?;
        let mix = render.get_mixformat().map_err(failed("format de la sortie"))?;
        let (sample_rate, channels) = (mix.get_samplespersec(), mix.get_nchannels());
        eprintln!("[fx] sortie : {} ({channels} canaux, {sample_rate} Hz)", device.get_friendlyname().unwrap_or_else(|_| device_id.clone()));
        if channels < 2 {
            // Casque Bluetooth en mode appel, le plus souvent : Windows mélange gauche et droite après le moteur.
            eprintln!("[fx] cette sortie est mono : le 8D et la largeur stéréo ne peuvent pas s'y entendre");
        }
        if sample_rate < 8_000 {
            return Err(EngineError::Unsupported(format!("fréquence d'échantillonnage inutilisable : {sample_rate} Hz")));
        }
        // Stéréo flottant des deux côtés : Windows convertit vers le format réel de la sortie.
        let format = WaveFormat::new(32, 32, SampleType::Float, sample_rate as usize, CHANNELS, None);
        let playback = StreamMode::PollingShared { autoconvert: true, buffer_duration_hns: RENDER_BUFFER_MS * HNS_PER_MS };
        render.initialize_client(&format, Direction::Render, playback, None).map_err(failed("préparation de la sortie"))?;
        let render_client = render.get_audiorenderclient().map_err(failed("client de sortie"))?;
        let buffer_frames = render.get_buffer_size().map_err(failed("taille du tampon de sortie"))?;

        let mut capture = AudioClient::new_application_loopback_client(pid, true).map_err(|error| {
            if LOOPBACK_WORKS.load(Ordering::Relaxed) {
                return failed("ouverture de la capture")(error);
            }
            EngineError::Unsupported(format!("la capture du son d'une app demande Windows 10 (version 2004) ou plus récent : {error}"))
        })?;
        let listening = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
        capture.initialize_client(&format, Direction::Capture, listening, None).map_err(failed("préparation de la capture"))?;
        let packets = capture.set_get_eventhandle().map_err(failed("signal de capture"))?;
        let capture_client = capture.get_audiocaptureclient().map_err(failed("client de capture"))?;

        render.start_stream().map_err(failed("démarrage de la sortie"))?;
        capture.start_stream().map_err(failed("démarrage de la capture"))?;
        LOOPBACK_WORKS.store(true, Ordering::Relaxed);

        let default_id = default_device_id(&enumerator);
        let on_default = default_id.as_ref() == Some(&device_id);
        let mut session = Self {
            pid,
            enumerator,
            device,
            device_id,
            render,
            render_client,
            capture,
            capture_client,
            packets,
            chain: Chain::new(shared, sample_rate as f32),
            sample_rate,
            buffer_frames,
            input: Vec::new(),
            output: Vec::new(),
            volume: None,
            takeover: Takeover::new(),
            quiet_waits: 0,
            silent_frames: 0,
            default_id,
            on_default,
            checked_at: Instant::now(),
            volume_watched_at: Instant::now(),
            // L'app change souvent de sortie juste après le moteur : les premières secondes sont surveillées de près.
            hurry_until: Instant::now() + OUTPUT_HURRY,
        };
        session.watch_volume();
        Ok(session)
    }

    /// Identifiant de la sortie où l'app joue en ce moment. En pause, le moteur ne suit la sortie par défaut que s'il y
    /// était : une sortie choisie pour l'app seule est gardée jusqu'à la reprise.
    fn wanted_device_id(&self) -> Option<String> {
        let tree = descendants(&processes(), self.pid);
        match app_device(&self.enumerator, &tree, Some(&self.device_id)) {
            Some(device) => device.get_id().ok(),
            None if self.on_default => default_device_id(&self.enumerator),
            None => None,
        }
    }

    fn frames_in(&self, milliseconds: u32) -> u32 {
        self.sample_rate * milliseconds / 1_000
    }

    fn pump(&mut self) -> Result<Pump, EngineError> {
        let wait = if self.chain.settled() { IDLE_WAIT_MS } else { ACTIVE_WAIT_MS };
        // Sans paquet, l'attente expire : ce n'est pas une panne, l'app est simplement muette.
        let signalled = self.packets.wait_for_event(wait).is_ok();
        let mut received = 0;
        while signalled && let Some(frames) = self.capture_client.get_next_packet_size().map_err(failed("lecture de la capture"))?.filter(|frames| *frames > 0) {
            let bytes = frames as usize * FRAME_BYTES;
            if self.input.len() < bytes {
                self.input.resize(bytes, 0);
            }
            let (read, _) = self.capture_client.read_from_device(&mut self.input[..bytes]).map_err(failed("lecture de la capture"))?;
            self.process(read as usize)?;
            received += read;
        }
        if received > 0 {
            if self.quiet_waits >= TAIL_AFTER_WAITS {
                self.hurry();
            }
            self.quiet_waits = 0;
        } else {
            self.quiet_waits = self.quiet_waits.saturating_add(1);
            if self.quiet_waits >= TAIL_AFTER_WAITS {
                if self.takeover.gain().is_some() && !self.chain.settled() {
                    self.ring_out()?;
                } else {
                    self.follow(0.0);
                }
            }
        }

        if self.checked_at.elapsed() >= HOUSEKEEPING {
            self.checked_at = Instant::now();
            let default_id = default_device_id(&self.enumerator);
            if default_id.is_some() && default_id != self.default_id {
                self.default_id = default_id;
                self.hurry();
            }
            let watch_every = if self.volume.is_some() && Instant::now() >= self.hurry_until { VOLUME_WATCH } else { VOLUME_SEARCH };
            if self.volume_watched_at.elapsed() >= watch_every {
                if self.wanted_device_id().is_some_and(|id| id != self.device_id) {
                    return Ok(Pump::OutputChanged);
                }
                self.volume_watched_at = Instant::now();
                self.watch_volume();
            }
        }
        Ok(Pump::Continue)
    }

    /// L'app a pu changer de sortie : elle est recherchée chaque seconde pendant un moment.
    fn hurry(&mut self) {
        self.hurry_until = Instant::now() + OUTPUT_HURRY;
    }

    /// L'app ne joue plus : les queues d'écho et de réverbération finissent de sonner sur une entrée muette.
    fn ring_out(&mut self) -> Result<(), EngineError> {
        let frames = self.frames_in(ACTIVE_WAIT_MS) as usize;
        let bytes = frames * FRAME_BYTES;
        if self.input.len() < bytes {
            self.input.resize(bytes, 0);
        }
        self.input[..bytes].fill(0);
        self.process(frames)
    }

    fn process(&mut self, frames: usize) -> Result<(), EngineError> {
        let started = self.chain.begin();
        let bytes = frames * FRAME_BYTES;
        let sample = |chunk: &[u8]| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        let captured_peak = self.input[..bytes].chunks_exact(size_of::<f32>()).map(|chunk| sample(chunk).abs()).fold(0.0f32, f32::max);
        if captured_peak == 0.0 {
            self.silent_frames = self.silent_frames.saturating_add(frames as u32);
        } else {
            if self.silent_frames >= self.frames_in(STREAM_GAP_MS) {
                self.hurry();
            }
            self.silent_frames = 0;
        }
        self.follow(captured_peak);

        let Some(gain) = self.takeover.gain() else {
            // Le son d'origine est encore audible : le moteur n'émet rien, il ne fait que mesurer.
            self.chain.hears(frames, captured_peak);
            self.chain.end(frames, captured_peak, 0.0, started);
            return Ok(());
        };
        let input_peak = captured_peak * gain;
        if self.output.len() < bytes {
            self.output.resize(bytes, 0);
        }
        if self.chain.hears(frames, input_peak) {
            for (dry, wet) in self.input[..bytes].chunks_exact(FRAME_BYTES).zip(self.output[..bytes].chunks_exact_mut(FRAME_BYTES)) {
                let [left, right] = self.chain.frame([sample(&dry[..4]) * gain, sample(&dry[4..]) * gain]);
                wet[..4].copy_from_slice(&left.to_le_bytes());
                wet[4..].copy_from_slice(&right.to_le_bytes());
            }
        } else {
            self.output[..bytes].fill(0);
        }

        let queued = self.buffer_frames.saturating_sub(self.render.get_available_space_in_frames().map_err(failed("état de la sortie"))?);
        if queued == 0 {
            // La sortie s'est vidée : on lui redonne de l'avance avant le son, sinon chaque paquet arriverait trop tard.
            let cushion = vec![0u8; self.frames_in(CUSHION_MS) as usize * FRAME_BYTES];
            self.render_client.write_to_device(&cushion, None).map_err(failed("écriture de la sortie"))?;
        }
        let space = self.render.get_available_space_in_frames().map_err(failed("état de la sortie"))? as usize;
        if queued <= self.frames_in(MAX_QUEUED_MS) && space > 0 {
            let fitting = frames.min(space) * FRAME_BYTES;
            self.render_client.write_to_device(&self.output[..fitting], None).map_err(failed("écriture de la sortie"))?;
        }
        self.chain.end(frames, input_peak, f64::from(queued), started);
        Ok(())
    }

    /// Fait avancer la reprise du son de l'app selon le niveau capté dans ce bloc.
    fn follow(&mut self, captured_peak: f32) {
        let Some(original) = self.volume.as_ref().map(|volume| volume.original) else { return };
        if self.takeover.hear(captured_peak, original, Instant::now()) {
            self.set_app_volume(self.takeover.app_volume(original));
            eprintln!("[fx] prise en main : {}", self.takeover.describe());
        }
    }

    fn set_app_volume(&self, level: f32) {
        for control in self.volume.iter().flat_map(|volume| &volume.controls) {
            write_volume(control, level);
        }
    }

    /// Le service audio de WebView2 peut redémarrer et rouvrir une session à plein volume : elle est reprise en main.
    fn watch_volume(&mut self) {
        let tree = descendants(&processes(), self.pid);
        let controls = session_volumes(&self.device, &tree);
        if controls.is_empty() {
            return;
        }
        let original = match &self.volume {
            Some(volume) => volume.original,
            None => controls.first().and_then(read_volume).filter(|level| *level > LEFTOVER_CEILING).unwrap_or(1.0),
        };
        self.volume = Some(AppVolume { controls, original });
        self.set_app_volume(self.takeover.app_volume(original));
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some(volume) = &self.volume {
            self.set_app_volume(volume.original);
        }
        // Les flux sont de toute façon fermés avec leurs clients : un refus d'arrêt ne change rien.
        let _ = self.capture.stop_stream();
        let _ = self.render.stop_stream();
    }
}
