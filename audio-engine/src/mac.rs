//! macOS : le son est capté par un tap Core Audio, réuni à la sortie réelle dans un périphérique agrégé.

use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::slice;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::{self, JoinHandle};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

use objc2_core_audio::{AudioObjectID, kAudioDevicePropertyDeviceIsAlive, kAudioDevicePropertyNominalSampleRate, kAudioDeviceProcessorOverload};
use objc2_core_audio_types::{
    AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioTimeStamp, AudioTimeStampFlags, kAudioFormatFlagIsBigEndian,
    kAudioFormatFlagIsFloat, kAudioFormatLinearPCM,
};

use crate::EngineError;
use crate::engine::{Chain, Shared, lock};
use crate::hal;

const OUTPUT_SETTLE_DELAY: Duration = Duration::from_millis(400);
/// Le rappel tourne sans arrêt, pause comprise : s'il ne compte plus de trames, la chaîne est morte.
/// Tant qu'elle est là, l'app est muette : l'arrêt est donc repéré vite.
const HEARTBEAT: Duration = Duration::from_millis(200);
const STALL_LIMIT: Duration = Duration::from_millis(700);
/// Une sortie Bluetooth met plus longtemps à demander son premier bloc.
const FIRST_BLOCK_LIMIT: Duration = Duration::from_secs(3);
/// Un contrôle qui arrive avec ce retard veut dire que le Mac sortait de veille : le silence du rappel est normal.
const SLEEP_GAP: Duration = Duration::from_secs(3);
/// Une reconstruction ratée est retentée : un casque Bluetooth met parfois plusieurs secondes à être utilisable.
/// Les premiers essais sont rapprochés : Core Audio refuse souvent une fois (« !obj ») juste après un arrêt.
const RETRY_DELAYS: [Duration; 8] = [
    Duration::from_millis(50),
    Duration::from_millis(150),
    Duration::from_millis(300),
    Duration::from_millis(700),
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
];
/// Des surcharges répétées font des craquements : les blocs sont agrandis pour laisser du temps au traitement.
const OVERLOAD_WINDOW: Duration = Duration::from_secs(10);
const OVERLOADS_TO_GROW: usize = 3;
const MIN_GROWN_BUFFER_FRAMES: u32 = 1024;
const MAX_BUFFER_FRAMES: u32 = 2048;
const SAMPLE_BYTES: usize = size_of::<f32>();
/// `kAudioDevicePermissionsError` : seul code par lequel Core Audio signale un refus d'accès.
const PERMISSION_STATUS: i32 = i32::from_be_bytes(*b"!hog");

enum Event {
    OutputChanged,
    /// Sortie débranchée ou fréquence changée par une autre app : l'agrégat ne suit pas, il faut le refaire.
    OutputLost,
    Overload,
    Shutdown,
}

pub(crate) struct Backend {
    events: Sender<Event>,
    supervisor: Option<JoinHandle<()>>,
    _output_listener: hal::PropertyListener,
}

impl Backend {
    pub(crate) fn start(pids: &[i32], shared: &Arc<Shared>) -> Result<Self, EngineError> {
        let (events, inbox) = mpsc::channel();
        let session = Session::start(pids, shared, &events, 0)?;

        let notifier = events.clone();
        let output_listener = hal::PropertyListener::default_output(move || {
            // Un envoi qui échoue signifie que le moteur s'arrête : il n'y a plus rien à reconstruire.
            let _ = notifier.send(Event::OutputChanged);
        })?;
        let supervisor = thread::Builder::new()
            .name("audiofx-supervisor".into())
            .spawn({
                let (pids, shared, events) = (pids.to_vec(), Arc::clone(shared), events.clone());
                move || Supervisor::new(session, pids, shared, events).run(&inbox)
            })
            .map_err(|error| EngineError::Unsupported(format!("fil de supervision impossible à lancer : {error}")))?;

        Ok(Self { events, supervisor: Some(supervisor), _output_listener: output_listener })
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        // Si le fil de supervision est déjà terminé, la session est déjà libérée : l'envoi peut échouer sans conséquence.
        let _ = self.events.send(Event::Shutdown);
        if let Some(supervisor) = self.supervisor.take() {
            // Une panique du fil a déjà libéré la session en déroulant sa pile.
            let _ = supervisor.join();
        }
    }
}

/// Garde la session en vie : la refait quand la sortie change ou disparaît, quand le rappel s'arrête,
/// et agrandit les blocs quand le traitement n'a pas le temps de suivre. La libère en sortant.
struct Supervisor {
    session: Option<Session>,
    pids: Vec<i32>,
    shared: Arc<Shared>,
    events: Sender<Event>,
    buffer_frames: u32,
    overloads: VecDeque<Instant>,
    seen_frames: u64,
    moved_at: Instant,
    /// La chaîne en place a déjà rendu au moins un bloc.
    flowing: bool,
    checked_at: Instant,
    retry: Option<(Instant, usize)>,
}

impl Supervisor {
    fn new(session: Session, pids: Vec<i32>, shared: Arc<Shared>, events: Sender<Event>) -> Self {
        let now = Instant::now();
        let seen_frames = shared.frames.load(Ordering::Relaxed);
        Self { session: Some(session), pids, shared, events, buffer_frames: 0, overloads: VecDeque::new(), seen_frames, moved_at: now, flowing: false, checked_at: now, retry: None }
    }

    fn run(mut self, inbox: &Receiver<Event>) {
        loop {
            let wait = self.retry.map_or(HEARTBEAT, |(due, _)| due.saturating_duration_since(Instant::now()).min(HEARTBEAT));
            match inbox.recv_timeout(wait) {
                Ok(Event::Shutdown) | Err(RecvTimeoutError::Disconnected) => return,
                Ok(Event::OutputChanged) => {
                    // Un branchement de casque déclenche plusieurs notifications : on attend que la sortie se stabilise.
                    if !settle(inbox) {
                        return;
                    }
                    let current = hal::default_output_device().ok();
                    if self.session.as_ref().is_none_or(|session| Some(session.output_device) != current) {
                        self.rebuild("sortie changée");
                    }
                }
                Ok(Event::OutputLost) => {
                    if !settle(inbox) {
                        return;
                    }
                    self.rebuild("sortie perdue ou fréquence changée");
                }
                Ok(Event::Overload) => self.overloaded(),
                Err(RecvTimeoutError::Timeout) => {}
            }
            self.heartbeat();
        }
    }

    fn overloaded(&mut self) {
        let now = Instant::now();
        self.overloads.push_back(now);
        while self.overloads.front().is_some_and(|at| now.duration_since(*at) > OVERLOAD_WINDOW) {
            self.overloads.pop_front();
        }
        let current = self.session.as_ref().map_or(0, |session| session.buffer_frames);
        if self.overloads.len() < OVERLOADS_TO_GROW || current >= MAX_BUFFER_FRAMES {
            return;
        }
        self.overloads.clear();
        self.buffer_frames = (current * 2).clamp(MIN_GROWN_BUFFER_FRAMES, MAX_BUFFER_FRAMES);
        let reason = format!("surcharges, blocs portés à {} trames", self.buffer_frames);
        self.rebuild(&reason);
    }

    fn heartbeat(&mut self) {
        let now = Instant::now();
        if now.duration_since(self.checked_at) > SLEEP_GAP {
            self.moved_at = now;
        }
        self.checked_at = now;
        let frames = self.shared.frames.load(Ordering::Relaxed);
        if frames != self.seen_frames {
            self.seen_frames = frames;
            self.moved_at = now;
            self.flowing = true;
        } else if self.session.is_some() && now.duration_since(self.moved_at) > if self.flowing { STALL_LIMIT } else { FIRST_BLOCK_LIMIT } {
            self.moved_at = now;
            self.rebuild("rappel audio arrêté");
        }
        if let Some((due, attempt)) = self.retry
            && now >= due
        {
            self.attempt(attempt);
        }
    }

    fn rebuild(&mut self, reason: &str) {
        println!("[fx] chaîne refaite : {reason}");
        self.session = None;
        self.attempt(0);
    }

    fn attempt(&mut self, attempt: usize) {
        self.retry = None;
        match Session::start(&self.pids, &self.shared, &self.events, self.buffer_frames) {
            Ok(session) => {
                *lock(&self.shared.failure) = None;
                self.shared.rebuilds.fetch_add(1, Ordering::Relaxed);
                self.session = Some(session);
                self.seen_frames = self.shared.frames.load(Ordering::Relaxed);
                self.moved_at = Instant::now();
                self.flowing = false;
            }
            Err(error) => match RETRY_DELAYS.get(attempt) {
                Some(delay) => {
                    eprintln!("[fx] reconstruction ratée ({error}), nouvel essai dans {} ms", delay.as_millis());
                    self.retry = Some((Instant::now() + *delay, attempt + 1));
                }
                None => *lock(&self.shared.failure) = Some(error),
            },
        }
    }
}

/// Laisse passer la rafale de notifications ; faux si le moteur s'arrête entre-temps.
fn settle(inbox: &Receiver<Event>) -> bool {
    loop {
        match inbox.recv_timeout(OUTPUT_SETTLE_DELAY) {
            Ok(Event::OutputChanged | Event::OutputLost | Event::Overload) => {}
            Ok(Event::Shutdown) | Err(RecvTimeoutError::Disconnected) => return false,
            Err(RecvTimeoutError::Timeout) => return true,
        }
    }
}

/// Chaîne Core Audio complète. L'ordre des champs fixe l'ordre de libération : les écoutes, l'arrêt du rappel,
/// la destruction de l'agrégat, puis du tap (le son de l'app redevient normal), enfin l'état du rappel.
struct Session {
    _listeners: Vec<hal::PropertyListener>,
    _io: hal::IoProc,
    _aggregate: hal::AggregateDevice,
    _tap: hal::Tap,
    _render: RenderHandle,
    output_device: AudioObjectID,
    buffer_frames: u32,
}

// SAFETY: l'API Core Audio s'appelle depuis n'importe quel fil, et l'état du rappel n'est touché
// que par le fil d'entrée/sortie tant que `_io` existe.
unsafe impl Send for Session {}

impl Session {
    fn start(pids: &[i32], shared: &Arc<Shared>, events: &Sender<Event>, buffer_frames: u32) -> Result<Self, EngineError> {
        let mut processes = Vec::new();
        for &pid in pids {
            if let Some(object) = hal::process_object(pid)?.filter(|object| !processes.contains(object)) {
                processes.push(object);
            }
        }
        if processes.is_empty() {
            return Err(EngineError::NoAudioProcess);
        }

        let tap = hal::Tap::create(&processes).map_err(flag_permission)?;
        let format = tap.format()?;
        ensure_float_samples(&format)?;
        let output_device = hal::default_output_device()?;
        let (output_uid, tap_uid) = (hal::device_uid(output_device)?, tap.uid()?);
        let aggregate = hal::AggregateDevice::create(&output_uid, &tap_uid)?;
        let sample_rate = aggregate.sample_rate().ok().filter(|rate| *rate > 0.0).unwrap_or(format.mSampleRate) as f32;
        if !(sample_rate.is_finite() && sample_rate >= 8_000.0) {
            return Err(EngineError::Unsupported(format!("fréquence d'échantillonnage inutilisable : {sample_rate} Hz")));
        }
        if buffer_frames > 0
            && let Err(error) = hal::set_buffer_frames(aggregate.id(), buffer_frames)
        {
            eprintln!("[fx] {error}");
        }
        let buffer_frames = hal::buffer_frames(aggregate.id()).unwrap_or(buffer_frames);

        let render = RenderHandle::new(RenderState {
            chain: Chain::new(shared, sample_rate),
            tap_channels: format.mChannelsPerFrame.clamp(1, 2) as usize,
        });
        // SAFETY: `render` est libéré après `io` (ordre des champs de `Session`) et n'est lu que par `render_callback`.
        let mut io = unsafe { hal::IoProc::create(&aggregate, Some(render_callback), render.0.as_ptr().cast())? };
        io.listen_to_tap_only()?;
        io.start().map_err(flag_permission)?;

        // Une écoute qui ne s'installe pas n'empêche pas de jouer : le battement du rappel reste en filet.
        let mut listeners = Vec::new();
        let lost: fn() -> Event = || Event::OutputLost;
        let overload: fn() -> Event = || Event::Overload;
        let watched = [
            (output_device, kAudioDevicePropertyDeviceIsAlive, "écoute de la sortie", lost),
            (output_device, kAudioDevicePropertyNominalSampleRate, "écoute de la fréquence", lost),
            (aggregate.id(), kAudioDeviceProcessorOverload, "écoute des surcharges", overload),
        ];
        for (object, selector, call, event) in watched {
            let sender = events.clone();
            match hal::PropertyListener::install(object, selector, call, move || {
                let _ = sender.send(event());
            }) {
                Ok(listener) => listeners.push(listener),
                Err(error) => eprintln!("[fx] {error}"),
            }
        }

        Ok(Self { _listeners: listeners, _io: io, _aggregate: aggregate, _tap: tap, _render: render, output_device, buffer_frames })
    }
}

fn flag_permission(error: EngineError) -> EngineError {
    match error {
        EngineError::CoreAudio { status: PERMISSION_STATUS, .. } => EngineError::PermissionDenied,
        other => other,
    }
}

fn ensure_float_samples(format: &AudioStreamBasicDescription) -> Result<(), EngineError> {
    let is_native_float = format.mFormatID == kAudioFormatLinearPCM
        && format.mFormatFlags & kAudioFormatFlagIsFloat != 0
        && format.mFormatFlags & kAudioFormatFlagIsBigEndian == 0
        && format.mBitsPerChannel as usize == SAMPLE_BYTES * 8;
    if is_native_float {
        Ok(())
    } else {
        Err(EngineError::Unsupported(format!(
            "format de tap inattendu (id {:#x}, drapeaux {:#x}, {} bits)",
            format.mFormatID, format.mFormatFlags, format.mBitsPerChannel
        )))
    }
}

struct RenderHandle(NonNull<RenderState>);

impl RenderHandle {
    fn new(state: RenderState) -> Self {
        Self(NonNull::from(Box::leak(Box::new(state))))
    }
}

impl Drop for RenderHandle {
    fn drop(&mut self) {
        // SAFETY: le pointeur vient de `Box::leak` et plus aucun rappel ne s'en sert (cf. `Session`).
        drop(unsafe { Box::from_raw(self.0.as_ptr()) });
    }
}

struct RenderState {
    chain: Chain,
    tap_channels: usize,
}

/// Un canal dans une liste de tampons Core Audio, qu'elle soit entrelacée ou non.
#[derive(Clone, Copy)]
struct Channel {
    samples: NonNull<f32>,
    stride: usize,
    frames: usize,
}

impl Channel {
    fn locate(buffers: &[AudioBuffer], mut index: usize) -> Option<Self> {
        for buffer in buffers {
            let channels = buffer.mNumberChannels as usize;
            if index < channels {
                let first = NonNull::new(buffer.mData.cast::<f32>())?;
                // SAFETY: le tampon contient `channels` échantillons par trame, `index` désigne l'un d'eux.
                let samples = unsafe { first.add(index) };
                return Some(Self { samples, stride: channels, frames: buffer.mDataByteSize as usize / (channels * SAMPLE_BYTES) });
            }
            index -= channels;
        }
        None
    }

    /// # Safety
    /// `frame` doit être inférieur à `self.frames` et le tampon d'origine encore valide.
    unsafe fn sample(self, frame: usize) -> *mut f32 {
        unsafe { self.samples.as_ptr().add(frame * self.stride) }
    }
}

impl RenderState {
    /// Exécuté sur le fil temps réel de Core Audio : ni allocation, ni attente, ni entrée/sortie.
    fn render(&mut self, input: &[AudioBuffer], output: &[AudioBuffer], transit_frames: f64) {
        let started = self.chain.begin();

        for buffer in output {
            if let Some(data) = NonNull::new(buffer.mData.cast::<u8>()) {
                // SAFETY: Core Audio fournit `mDataByteSize` octets inscriptibles derrière `mData`.
                unsafe { ptr::write_bytes(data.as_ptr(), 0, buffer.mDataByteSize as usize) };
            }
        }

        // Le flux du tap suit ceux de la sortie réelle dans l'agrégat : ses canaux sont les derniers.
        let input_channels: usize = input.iter().map(|buffer| buffer.mNumberChannels as usize).sum();
        let first_tap_channel = input_channels.saturating_sub(self.tap_channels);
        let input_left = Channel::locate(input, first_tap_channel);
        let input_right = if self.tap_channels > 1 { Channel::locate(input, first_tap_channel + 1) } else { input_left };
        let output_left = Channel::locate(output, 0);
        let output_right = Channel::locate(output, 1);

        let frames = [input_left, input_right, output_left, output_right].iter().flatten().map(|channel| channel.frames).min().unwrap_or(0);
        let mut input_peak = 0.0f32;
        for frame in 0..frames {
            // SAFETY: `frame < frames`, plus petite longueur des canaux utilisés, tous valides pendant ce rappel.
            let read = |channel: Option<Channel>| channel.map_or(0.0, |channel| unsafe { channel.sample(frame).read() });
            input_peak = input_peak.max(read(input_left).abs()).max(read(input_right).abs());
        }
        let compensation = self.chain.source_compensation(input_peak);
        let input_peak = input_peak * compensation;
        // En pause, l'entrée est un silence exact : la sortie, déjà remise à zéro, part telle quelle.
        let active = self.chain.hears(frames, input_peak);
        for frame in 0..if active { frames } else { 0 } {
            // SAFETY: `frame < frames`, plus petite longueur des canaux utilisés, tous valides pendant ce rappel.
            let read = |channel: Option<Channel>| channel.map_or(0.0, |channel| unsafe { channel.sample(frame).read() } * compensation);
            let [left, right] = self.chain.frame([read(input_left), read(input_right)]);
            // SAFETY: mêmes garanties que pour la lecture ; les tampons de sortie sont inscriptibles.
            unsafe {
                match (output_left, output_right) {
                    (Some(left_channel), Some(right_channel)) => {
                        left_channel.sample(frame).write(left);
                        right_channel.sample(frame).write(right);
                    }
                    (Some(mono), None) | (None, Some(mono)) => mono.sample(frame).write((left + right) * 0.5),
                    (None, None) => {}
                }
            }
        }

        self.chain.end(frames, input_peak, transit_frames, started);
    }
}

unsafe extern "C-unwind" fn render_callback(
    _device: AudioObjectID,
    _now: NonNull<AudioTimeStamp>,
    input: NonNull<AudioBufferList>,
    input_time: NonNull<AudioTimeStamp>,
    output: NonNull<AudioBufferList>,
    output_time: NonNull<AudioTimeStamp>,
    client: *mut c_void,
) -> i32 {
    // SAFETY: `client` est l'état confié à `IoProc::create`, réservé à ce rappel ; Core Audio garantit
    // des listes de `mNumberBuffers` tampons valides pour la durée de l'appel.
    unsafe {
        let state = &mut *client.cast::<RenderState>();
        let buffers = |list: NonNull<AudioBufferList>| {
            let list = list.as_ptr();
            slice::from_raw_parts(ptr::addr_of!((*list).mBuffers).cast::<AudioBuffer>(), (*list).mNumberBuffers as usize)
        };
        // Écart entre l'instant où le son capté a été produit et celui où notre sortie sera jouée,
        // tel que le compte l'agrégat : c'est le retard que le passage par le moteur ajoute.
        let (captured, played) = (input_time.as_ref(), output_time.as_ref());
        let dated = AudioTimeStampFlags::SampleTimeValid;
        let both_dated = captured.mFlags.contains(dated) && played.mFlags.contains(dated);
        let transit_frames = if both_dated { played.mSampleTime - captured.mSampleTime } else { 0.0 };
        state.render(buffers(input), buffers(output), transit_frames);
    }
    0
}
