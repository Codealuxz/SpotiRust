//! Linux : PulseAudio, ou PipeWire par pipewire-pulse. Les flux de l'app (Chrome et ses enfants) sont déplacés vers une
//! sortie virtuelle ; le moteur en lit le « monitor », traite le son et le rejoue sur la vraie sortie.
//!
//! Le serveur est piloté par `pactl`, et le son passe par `parec` et `pacat` (paquet pulseaudio-utils) : rien n'est lié
//! à libpulse, l'app démarre même sur un système sans eux. Démonter la sortie virtuelle rend aussitôt les flux à la
//! sortie par défaut : un arrêt brutal ne laisse pas l'app muette.

use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::EngineError;
use crate::engine::{Chain, Shared, lock};

const SINK: &str = "spotirust_fx";
const SINK_DESCRIPTION: &str = "SpotiRust";
const SAMPLE_RATE: u32 = 48_000;
const CHANNELS: usize = 2;
const FRAME_BYTES: usize = CHANNELS * size_of::<f32>();
/// 10 ms : la taille des blocs lus puis traités.
const BLOCK_FRAMES: usize = 480;
const CAPTURE_LATENCY_MS: u32 = 20;
const PLAYBACK_LATENCY_MS: u32 = 40;
/// Le tuyau vers `pacat` est réduit à ~40 ms : si la sortie virtuelle bat un peu plus vite que la carte son,
/// le retard ne peut pas grandir au-delà.
const PLAYBACK_PIPE_BYTES: i32 = 16 * 1024;
/// Les flux sont suivis aux événements du serveur (`pactl subscribe`) ; ce relevé régulier rattrape ce qu'ils manqueraient.
const STREAM_WATCH: Duration = Duration::from_secs(2);
const REBUILD_DELAY: Duration = Duration::from_millis(400);
const STOP_POLL: Duration = Duration::from_millis(100);

fn unsupported(reason: impl Into<String>) -> EngineError {
    EngineError::Unsupported(reason.into())
}

fn pactl(args: &[&str]) -> Result<String, String> {
    let output = Command::new("pactl")
        .args(args)
        // Les sorties de pactl sont traduites : elles ne sont lues qu'en anglais.
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn default_sink() -> Option<String> {
    if let Ok(name) = pactl(&["get-default-sink"]) {
        let name = name.trim();
        if !name.is_empty() {
            return Some(name.to_string());
        }
    }
    // pactl d'avant 15 : pas de get-default-sink.
    pactl(&["info"]).ok()?.lines().find_map(|line| line.strip_prefix("Default Sink: ")).map(|name| name.trim().to_string()).filter(|name| !name.is_empty())
}

/// Démonte les sorties virtuelles laissées par un moteur arrêté net.
fn unload_leftovers() {
    let Ok(modules) = pactl(&["list", "short", "modules"]) else { return };
    for line in modules.lines() {
        let mut fields = line.split('\t');
        let (Some(index), Some(name), Some(arguments)) = (fields.next(), fields.next(), fields.next()) else { continue };
        if name == "module-null-sink" && arguments.split_whitespace().any(|argument| argument == format!("sink_name={SINK}")) {
            let _ = pactl(&["unload-module", index]);
        }
    }
}

/// PID et PID parent de tous les processus, lus dans /proc.
fn process_parents() -> Vec<(u32, u32)> {
    let Ok(entries) = std::fs::read_dir("/proc") else { return Vec::new() };
    entries
        .filter_map(|entry| {
            let pid: u32 = entry.ok()?.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            // Le nom du processus, entre parenthèses, peut contenir des espaces : on lit après la dernière.
            let after = &stat[stat.rfind(')')? + 1..];
            let parent = after.split_whitespace().nth(1)?.parse().ok()?;
            Some((pid, parent))
        })
        .collect()
}

fn descendants(root: u32) -> HashSet<u32> {
    let all = process_parents();
    let mut tree = HashSet::from([root]);
    loop {
        let before = tree.len();
        for (pid, parent) in &all {
            if tree.contains(parent) {
                tree.insert(*pid);
            }
        }
        if tree.len() == before {
            return tree;
        }
    }
}

struct SinkInput {
    index: String,
    sink: String,
    pid: Option<u32>,
}

fn sink_inputs() -> Vec<SinkInput> {
    let Ok(listing) = pactl(&["list", "sink-inputs"]) else { return Vec::new() };
    let mut inputs: Vec<SinkInput> = Vec::new();
    for line in listing.lines() {
        let line = line.trim();
        if let Some(index) = line.strip_prefix("Sink Input #") {
            inputs.push(SinkInput { index: index.trim().to_string(), sink: String::new(), pid: None });
        } else if let Some(current) = inputs.last_mut() {
            if let Some(sink) = line.strip_prefix("Sink: ") {
                current.sink = sink.trim().to_string();
            } else if let Some(pid) = line.strip_prefix("application.process.id = ") {
                current.pid = pid.trim_matches('"').parse().ok();
            }
        }
    }
    inputs
}

fn sink_index(name: &str) -> Option<String> {
    pactl(&["list", "short", "sinks"]).ok()?.lines().find_map(|line| {
        let mut fields = line.split('\t');
        let index = fields.next()?;
        (fields.next()? == name).then(|| index.to_string())
    })
}

/// Fait passer les flux de l'app par la sortie virtuelle, et en sort tout flux qui n'est pas à elle : le serveur
/// retient la sortie d'une application, il pourrait sinon y envoyer un autre Chrome lancé à côté.
fn route_streams(app_pid: u32, helpers: &HashSet<u32>, fallback: &str) -> bool {
    let Some(virtual_sink) = sink_index(SINK) else { return false };
    let tree = descendants(app_pid);
    let mut routed = false;
    for input in sink_inputs() {
        let ours = input.pid.is_some_and(|pid| tree.contains(&pid) && !helpers.contains(&pid));
        if ours && input.sink != virtual_sink {
            routed |= pactl(&["move-sink-input", &input.index, SINK]).is_ok();
        } else if !ours && input.sink == virtual_sink {
            let _ = pactl(&["move-sink-input", &input.index, fallback]);
        }
    }
    routed
}

/// Une fois l'app fermée, ses flux reviennent d'eux-mêmes sur la sortie par défaut avec la sortie virtuelle démontée.
pub fn restore_app_volume(_app_pid: i32) -> bool {
    unload_leftovers();
    true
}

/// Toute l'arborescence de l'app est suivie à partir d'elle : Chrome est son enfant.
pub fn find_audio_pids(app_pid: i32) -> Vec<i32> {
    vec![app_pid]
}

fn broken(call: &'static str) -> impl Fn(std::io::Error) -> EngineError {
    move |error| unsupported(format!("{call} : {error}"))
}

fn spawn(program: &str, args: &[String]) -> Result<Child, EngineError> {
    Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| unsupported(format!("{program} ne démarre pas ({error}) : installe le paquet pulseaudio-utils")))
}

struct Session {
    module: String,
    output_device: String,
    capture: Child,
    playback: Child,
    reader: ChildStdout,
    writer: ChildStdin,
    chain: Chain,
    input: Vec<u8>,
    output: Vec<u8>,
}

impl Session {
    fn open(shared: &Arc<Shared>, helpers: &Mutex<HashSet<u32>>) -> Result<Self, EngineError> {
        pactl(&["info"]).map_err(|error| unsupported(format!("serveur de son injoignable par pactl ({error}) : il faut PulseAudio, ou PipeWire avec pipewire-pulse")))?;
        unload_leftovers();
        let output_device = default_sink().ok_or_else(|| unsupported("aucune sortie son par défaut"))?;
        let module = pactl(&[
            "load-module",
            "module-null-sink",
            &format!("sink_name={SINK}"),
            &format!("rate={SAMPLE_RATE}"),
            &format!("channels={CHANNELS}"),
            &format!("sink_properties=device.description={SINK_DESCRIPTION}"),
        ])
        .map_err(|error| unsupported(format!("sortie virtuelle impossible à créer : {error}")))?
        .trim()
        .to_string();

        let common = |latency: u32, name: &str| {
            vec![
                "--format=float32le".to_string(),
                format!("--rate={SAMPLE_RATE}"),
                format!("--channels={CHANNELS}"),
                format!("--latency-msec={latency}"),
                "--client-name=SpotiRust".to_string(),
                format!("--stream-name={name}"),
                "--raw".to_string(),
            ]
        };
        let mut capture_args = vec![format!("--device={SINK}.monitor")];
        capture_args.extend(common(CAPTURE_LATENCY_MS, "Capture"));
        let mut playback_args = vec!["--playback".to_string(), format!("--device={output_device}")];
        playback_args.extend(common(PLAYBACK_LATENCY_MS, "Effets"));

        let unload = |error: EngineError| {
            let _ = pactl(&["unload-module", &module]);
            error
        };
        let mut capture = spawn("parec", &capture_args).map_err(unload)?;
        let mut playback = match spawn("pacat", &playback_args) {
            Ok(child) => child,
            Err(error) => {
                let _ = capture.kill();
                let _ = capture.wait();
                return Err(unload(error));
            }
        };
        *lock(helpers) = HashSet::from([capture.id(), playback.id()]);
        let reader = capture.stdout.take().ok_or_else(|| unsupported("capture sans sortie"))?;
        let writer = playback.stdin.take().ok_or_else(|| unsupported("lecture sans entrée"))?;
        // SAFETY: le descripteur appartient à `writer`, vivant ; une taille refusée laisse simplement celle par défaut.
        unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_SETPIPE_SZ, PLAYBACK_PIPE_BYTES) };
        println!("[fx] sortie : {output_device}");
        Ok(Self {
            module,
            output_device,
            capture,
            playback,
            reader,
            writer,
            chain: Chain::new(shared, SAMPLE_RATE as f32),
            input: vec![0; BLOCK_FRAMES * FRAME_BYTES],
            output: vec![0; BLOCK_FRAMES * FRAME_BYTES],
        })
    }

    fn pump(&mut self) -> Result<(), EngineError> {
        self.reader.read_exact(&mut self.input).map_err(broken("capture interrompue"))?;
        let started = self.chain.begin();
        let sample = |chunk: &[u8]| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        let input_peak = self.input.chunks_exact(size_of::<f32>()).map(|chunk| sample(chunk).abs()).fold(0.0f32, f32::max);
        if self.chain.hears(BLOCK_FRAMES, input_peak) {
            for (dry, wet) in self.input.chunks_exact(FRAME_BYTES).zip(self.output.chunks_exact_mut(FRAME_BYTES)) {
                let [left, right] = self.chain.frame([sample(&dry[..4]), sample(&dry[4..])]);
                wet[..4].copy_from_slice(&left.to_le_bytes());
                wet[4..].copy_from_slice(&right.to_le_bytes());
            }
        } else {
            self.output.fill(0);
        }
        self.writer.write_all(&self.output).map_err(broken("lecture interrompue"))?;
        let transit = f64::from((CAPTURE_LATENCY_MS + PLAYBACK_LATENCY_MS) * SAMPLE_RATE / 1000);
        self.chain.end(BLOCK_FRAMES, input_peak, transit, started);
        Ok(())
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        for child in [&mut self.capture, &mut self.playback] {
            let _ = child.kill();
            let _ = child.wait();
        }
        // Les flux de l'app retournent d'eux-mêmes sur la sortie par défaut.
        let _ = pactl(&["unload-module", &self.module]);
    }
}

pub(crate) struct Backend {
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
    router: Option<JoinHandle<()>>,
}

impl Backend {
    pub(crate) fn start(pids: &[i32], shared: &Arc<Shared>) -> Result<Self, EngineError> {
        let app_pid = *pids.first().ok_or(EngineError::NoAudioProcess)? as u32;
        let stop = Arc::new(AtomicBool::new(false));
        let helpers = Arc::new(Mutex::new(HashSet::new()));
        let output = Arc::new(Mutex::new(String::new()));
        let output_changed = Arc::new(AtomicBool::new(false));
        let (ready, outcome) = mpsc::sync_channel(1);
        let thread_failed = |error: std::io::Error| unsupported(format!("fil audio impossible à lancer : {error}"));
        let worker = thread::Builder::new()
            .name("audiofx-pulse".into())
            .spawn({
                let (shared, stop, helpers, output, output_changed) = (Arc::clone(shared), Arc::clone(&stop), Arc::clone(&helpers), Arc::clone(&output), Arc::clone(&output_changed));
                move || run(&shared, &stop, &helpers, &output, &output_changed, &ready)
            })
            .map_err(thread_failed)?;
        match outcome.recv() {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                let _ = worker.join();
                return Err(error);
            }
            Err(_) => return Err(unsupported("le fil audio s'est arrêté avant d'ouvrir la capture")),
        }
        let router = thread::Builder::new()
            .name("audiofx-routes".into())
            .spawn({
                let (stop, helpers, output, output_changed) = (Arc::clone(&stop), Arc::clone(&helpers), Arc::clone(&output), Arc::clone(&output_changed));
                move || route_loop(app_pid, &stop, &helpers, &output, &output_changed)
            })
            .map_err(thread_failed);
        let router = match router {
            Ok(router) => router,
            Err(error) => {
                stop.store(true, Ordering::Release);
                let _ = worker.join();
                return Err(error);
            }
        };
        Ok(Self { stop, worker: Some(worker), router: Some(router) })
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        for handle in [self.router.take(), self.worker.take()].into_iter().flatten() {
            let _ = handle.join();
        }
    }
}

/// Suit les flux de l'app (Chrome rouvre les siens à chaque titre) et la sortie par défaut.
fn route_loop(app_pid: u32, stop: &AtomicBool, helpers: &Mutex<HashSet<u32>>, output: &Mutex<String>, output_changed: &AtomicBool) {
    let (wake, woken) = mpsc::channel();
    let mut subscription = Command::new("pactl").arg("subscribe").env("LC_ALL", "C").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok();
    if let Some(events) = subscription.as_mut().and_then(|child| child.stdout.take()) {
        thread::spawn(move || {
            for line in BufReader::new(events).lines().map_while(Result::ok) {
                // Un nouveau flux (Chrome en ouvre un à la reprise) ou un changement de sortie par défaut.
                let relevant = (line.contains("'new'") && line.contains("sink-input")) || line.contains("on server");
                if relevant && wake.send(()).is_err() {
                    return;
                }
            }
        });
    }
    let mut announced = false;
    let mut last = Instant::now() - STREAM_WATCH;
    while !stop.load(Ordering::Acquire) {
        let event = woken.recv_timeout(STOP_POLL).is_ok();
        if event || last.elapsed() >= STREAM_WATCH {
            last = Instant::now();
            let current = lock(output).clone();
            let helpers = lock(helpers).clone();
            if route_streams(app_pid, &helpers, &current) && !announced {
                announced = true;
                println!("[fx] son de l'app repris par le moteur");
            }
            if let Some(wanted) = default_sink()
                && wanted != SINK
                && !current.is_empty()
                && wanted != current
            {
                output_changed.store(true, Ordering::Release);
            }
        }
    }
    if let Some(mut child) = subscription {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn run(shared: &Arc<Shared>, stop: &AtomicBool, helpers: &Mutex<HashSet<u32>>, output: &Mutex<String>, output_changed: &AtomicBool, ready: &mpsc::SyncSender<Result<(), EngineError>>) {
    let opened = Session::open(shared, helpers);
    if let Ok(session) = &opened {
        *lock(output) = session.output_device.clone();
    }
    let _ = ready.send(opened.as_ref().map(|_| ()).map_err(Clone::clone));
    let Ok(mut session) = opened else { return };

    while !stop.load(Ordering::Acquire) {
        let outcome = session.pump();
        if outcome.is_ok() && !output_changed.swap(false, Ordering::AcqRel) {
            continue;
        }
        if let Err(error) = &outcome {
            eprintln!("[fx] {error}");
        }
        drop(session);
        thread::sleep(REBUILD_DELAY);
        match Session::open(shared, helpers) {
            Ok(rebuilt) => {
                *lock(output) = rebuilt.output_device.clone();
                shared.rebuilds.fetch_add(1, Ordering::Relaxed);
                session = rebuilt;
            }
            Err(error) => {
                *lock(&shared.failure) = Some(error);
                while !stop.load(Ordering::Acquire) {
                    thread::sleep(STOP_POLL);
                }
                return;
            }
        }
    }
}
