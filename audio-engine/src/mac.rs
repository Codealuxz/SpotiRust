//! macOS : le son est capté par un tap Core Audio, réuni à la sortie réelle dans un périphérique agrégé.

use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::slice;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use objc2_core_audio::AudioObjectID;
use objc2_core_audio_types::{
    AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioTimeStamp, AudioTimeStampFlags, kAudioFormatFlagIsBigEndian,
    kAudioFormatFlagIsFloat, kAudioFormatLinearPCM,
};

use crate::EngineError;
use crate::engine::{Chain, Shared, lock};
use crate::hal;

const OUTPUT_SETTLE_DELAY: Duration = Duration::from_millis(400);
const SAMPLE_BYTES: usize = size_of::<f32>();
/// `kAudioDevicePermissionsError` : seul code par lequel Core Audio signale un refus d'accès.
const PERMISSION_STATUS: i32 = i32::from_be_bytes(*b"!hog");

enum Event {
    OutputChanged,
    Shutdown,
}

pub(crate) struct Backend {
    events: Sender<Event>,
    supervisor: Option<JoinHandle<()>>,
    _output_listener: hal::DefaultOutputListener,
}

impl Backend {
    pub(crate) fn start(pids: &[i32], shared: &Arc<Shared>) -> Result<Self, EngineError> {
        let session = Session::start(pids, shared)?;

        let (events, inbox) = mpsc::channel();
        let notifier = events.clone();
        let output_listener = hal::DefaultOutputListener::install(move || {
            // Un envoi qui échoue signifie que le moteur s'arrête : il n'y a plus rien à reconstruire.
            let _ = notifier.send(Event::OutputChanged);
        })?;
        let supervisor = thread::Builder::new()
            .name("audiofx-supervisor".into())
            .spawn({
                let (pids, shared) = (pids.to_vec(), Arc::clone(shared));
                move || supervise(session, &pids, &shared, &inbox)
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

/// Garde la session en vie et la reconstruit quand la sortie par défaut change ; la libère en sortant.
fn supervise(session: Session, pids: &[i32], shared: &Arc<Shared>, inbox: &Receiver<Event>) {
    let mut session = Some(session);
    while let Ok(Event::OutputChanged) = inbox.recv() {
        // Un branchement de casque déclenche plusieurs notifications : on attend que la sortie se stabilise.
        loop {
            match inbox.recv_timeout(OUTPUT_SETTLE_DELAY) {
                Ok(Event::OutputChanged) => {}
                Ok(Event::Shutdown) | Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => break,
            }
        }
        let current_output = hal::default_output_device().ok();
        if session.as_ref().is_some_and(|session| Some(session.output_device) == current_output) {
            continue;
        }
        session = None;
        let rebuilt = Session::start(pids, shared);
        *lock(&shared.failure) = rebuilt.as_ref().err().cloned();
        if let Ok(rebuilt) = rebuilt {
            shared.rebuilds.fetch_add(1, Ordering::Relaxed);
            session = Some(rebuilt);
        }
    }
}

/// Chaîne Core Audio complète. L'ordre des champs fixe l'ordre de libération : arrêt du rappel,
/// destruction de l'agrégat, puis du tap (le son de l'app redevient normal), enfin l'état du rappel.
struct Session {
    _io: hal::IoProc,
    _aggregate: hal::AggregateDevice,
    _tap: hal::Tap,
    _render: RenderHandle,
    output_device: AudioObjectID,
}

// SAFETY: l'API Core Audio s'appelle depuis n'importe quel fil, et l'état du rappel n'est touché
// que par le fil d'entrée/sortie tant que `_io` existe.
unsafe impl Send for Session {}

impl Session {
    fn start(pids: &[i32], shared: &Arc<Shared>) -> Result<Self, EngineError> {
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

        let render = RenderHandle::new(RenderState {
            chain: Chain::new(shared, sample_rate),
            tap_channels: format.mChannelsPerFrame.clamp(1, 2) as usize,
        });
        // SAFETY: `render` est libéré après `io` (ordre des champs de `Session`) et n'est lu que par `render_callback`.
        let mut io = unsafe { hal::IoProc::create(&aggregate, Some(render_callback), render.0.as_ptr().cast())? };
        io.listen_to_tap_only()?;
        io.start().map_err(flag_permission)?;

        Ok(Self { _io: io, _aggregate: aggregate, _tap: tap, _render: render, output_device })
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
