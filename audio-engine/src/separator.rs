//! Karaoké par modèle : un réseau MDX-Net (UVR, licence MIT) sépare l'instrumental de la voix.
//! Le modèle voit 6 s de son d'un coup ; il tourne sur un fil à part, par fenêtres glissantes,
//! et rend le son avec un retard fixe de l'ordre de deux secondes.
//!
//! Le fil audio ne fait que déposer le son capté et reprendre le son séparé, par deux files sans verrou.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use ort::session::Session;
use ort::value::Tensor;
use realfft::num_complex::Complex32;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use rtrb::{Consumer, Producer, RingBuffer};

/// Taux auquel le modèle a été entraîné.
const MODEL_RATE: f64 = 44_100.0;
const N_FFT: usize = 6_144;
const HOP: usize = 1_024;
const DIM_F: usize = 3_072;
const DIM_T: usize = 256;
const BINS: usize = N_FFT / 2 + 1;
/// Gain que l'auteur du modèle applique à l'instrumental qu'il rend.
const COMPENSATE: f32 = 1.022;
/// Trames calculées entre deux passages du modèle : environ 0,56 s.
const STEP_FRAMES: usize = 24;
/// Trames d'avenir laissées au modèle après la dernière trame rendue : sans elles, la fin de fenêtre est moins nette.
const FUTURE_FRAMES: usize = 24;
/// Somme des carrés de la fenêtre de Hann sur ses recouvrements (pas = N_FFT / 6).
const OVERLAP_GAIN: f32 = 2.25;
const QUEUE_SECONDS: f64 = 12.0;
const IDLE_WAIT: Duration = Duration::from_millis(5);

/// Mémoire prise par le modèle chargé (écart d'empreinte du processus au chargement), 0 sans modèle.
static MODEL_BYTES: AtomicU64 = AtomicU64::new(0);

/// Mémoire occupée par le karaoké, pour l'afficher à part de celle de l'app.
pub fn karaoke_memory() -> u64 {
    MODEL_BYTES.load(Ordering::Relaxed)
}

#[cfg(target_os = "macos")]
fn footprint() -> u64 {
    // SAFETY: structure de données brutes, valide remplie de zéros.
    let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
    // SAFETY: `info` a la taille attendue par la variante V2 demandée, pour le processus courant.
    let status = unsafe { libc::proc_pid_rusage(std::process::id() as i32, libc::RUSAGE_INFO_V2, (&raw mut info).cast()) };
    if status == 0 { info.ri_phys_footprint } else { 0 }
}

#[cfg(not(target_os = "macos"))]
fn footprint() -> u64 {
    0
}

/// Côté fil audio : ce qu'il dépose et ce qu'il reprend.
pub(crate) struct Ports {
    pub(crate) captured: Producer<[f32; 2]>,
    /// Trames rendues : instrumental gauche, droite, puis le son d'origine passé par le même chemin, gauche, droite.
    pub(crate) separated: Consumer<[f32; 4]>,
}

pub(crate) struct Control {
    stop: AtomicBool,
    resets: AtomicU64,
    ready: AtomicBool,
    failed: AtomicBool,
    run_micros: AtomicU32,
}

impl Control {
    pub(crate) fn request_reset(&self) {
        self.resets.fetch_add(1, Ordering::Release);
    }

    pub(crate) fn is_ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }

    pub(crate) fn has_failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    pub(crate) fn run_millis(&self) -> f32 {
        self.run_micros.load(Ordering::Relaxed) as f32 / 1_000.0
    }
}

pub(crate) struct Separator {
    pub(crate) control: Arc<Control>,
    worker: Option<JoinHandle<()>>,
}

impl Separator {
    pub(crate) fn start(model: &Path, sample_rate: f32) -> (Separator, Ports) {
        let capacity = (QUEUE_SECONDS * f64::from(sample_rate)) as usize;
        let (captured, captured_rx) = RingBuffer::new(capacity);
        let (separated_tx, separated) = RingBuffer::new(capacity);
        let control = Arc::new(Control { stop: AtomicBool::new(false), resets: AtomicU64::new(0), ready: AtomicBool::new(false), failed: AtomicBool::new(false), run_micros: AtomicU32::new(0) });
        let model = model.to_path_buf();
        let shared = Arc::clone(&control);
        let worker = thread::Builder::new()
            .name("karaoke".into())
            .spawn(move || run(&model, f64::from(sample_rate), &shared, captured_rx, separated_tx))
            .ok();
        if worker.is_none() {
            control.failed.store(true, Ordering::Release);
        }
        (Separator { control, worker }, Ports { captured, separated })
    }
}

impl Drop for Separator {
    fn drop(&mut self) {
        self.control.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn environment() -> Option<&'static ort::environment::Environment> {
    static ENVIRONMENT: OnceLock<Option<ort::environment::Environment>> = OnceLock::new();
    ENVIRONMENT
        .get_or_init(|| match ort::init().with_name("spotirust-karaoke").build() {
            Ok(environment) => Some(environment),
            Err(error) => {
                eprintln!("[karaoké] moteur d'inférence indisponible : {error}");
                None
            }
        })
        .as_ref()
}

fn open_session(model: &Path) -> ort::Result<Session> {
    let Some(environment) = environment() else {
        return Err(ort::Error::new("environnement absent"));
    };
    // Le calcul part sur la carte graphique : un seul fil suffit, et il reste compté avec le moteur audio.
    let builder = Session::builder(environment)?.with_intra_threads(1)?.with_inter_threads(1)?;
    #[cfg(target_os = "macos")]
    let builder = {
        use ort::ep::coreml::{CoreML, ModelFormat};
        // Le cache évite de recompiler le modèle pour le Neural Engine à chaque lancement.
        let cache = model.with_extension("coreml-cache");
        let _ = std::fs::create_dir_all(&cache);
        builder.with_execution_providers([CoreML::default().with_model_format(ModelFormat::MLProgram).with_model_cache_dir(cache.display()).build()])?
    };
    let mut builder = builder;
    builder.commit_from_file(model)
}

fn run(model: &PathBuf, device_rate: f64, control: &Control, captured: Consumer<[f32; 2]>, separated: Producer<[f32; 4]>) {
    let before = footprint();
    separate(model, device_rate, control, captured, separated, before);
    MODEL_BYTES.store(0, Ordering::Relaxed);
}

fn separate(model: &PathBuf, device_rate: f64, control: &Control, mut captured: Consumer<[f32; 2]>, mut separated: Producer<[f32; 4]>, before: u64) {
    let mut session = match open_session(model) {
        Ok(session) => session,
        Err(error) => {
            eprintln!("[karaoké] modèle illisible : {error}");
            control.failed.store(true, Ordering::Release);
            return;
        }
    };
    let mut stream = Stream::new(device_rate);
    // Premier passage à vide : CoreML compile le modèle maintenant plutôt qu'au premier titre.
    if let Err(error) = stream.infer(&mut session) {
        eprintln!("[karaoké] premier passage refusé : {error}");
        control.failed.store(true, Ordering::Release);
        return;
    }
    stream = Stream::new(device_rate);
    MODEL_BYTES.store(footprint().saturating_sub(before), Ordering::Relaxed);
    control.ready.store(true, Ordering::Release);
    println!("[karaoké] modèle prêt");

    let mut seen_resets = control.resets.load(Ordering::Acquire);
    while !control.stop.load(Ordering::Acquire) {
        let resets = control.resets.load(Ordering::Acquire);
        if resets != seen_resets {
            seen_resets = resets;
            stream = Stream::new(device_rate);
            while captured.pop().is_ok() {}
        }
        let mut took = false;
        while let Ok(frame) = captured.pop() {
            stream.feed(frame);
            took = true;
        }
        if stream.due() {
            let started = std::time::Instant::now();
            if let Err(error) = stream.infer(&mut session) {
                eprintln!("[karaoké] passage refusé : {error}");
                control.failed.store(true, Ordering::Release);
                return;
            }
            control.run_micros.store(started.elapsed().as_micros().min(u128::from(u32::MAX)) as u32, Ordering::Relaxed);
            stream.drain(&mut separated);
        } else if !took {
            thread::sleep(IDLE_WAIT);
        }
    }
}

/// Rééchantillonnage d'Hermite à 4 points, en continu : assez fidèle pour passer de 48 kHz à 44,1 kHz et revenir.
struct Resampler<const N: usize> {
    history: [[f32; N]; 4],
    position: f64,
    step: f64,
}

impl<const N: usize> Resampler<N> {
    fn new(from: f64, to: f64) -> Self {
        Self { history: [[0.0; N]; 4], position: 0.0, step: from / to }
    }

    fn push(&mut self, frame: [f32; N], out: &mut impl FnMut([f32; N])) {
        self.history = [self.history[1], self.history[2], self.history[3], frame];
        while self.position < 1.0 {
            let t = self.position as f32;
            let [a, b, c, d] = self.history;
            out(std::array::from_fn(|channel| {
                let (y0, y1, y2, y3) = (a[channel], b[channel], c[channel], d[channel]);
                let c1 = 0.5 * (y2 - y0);
                let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
                let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
                ((c3 * t + c2) * t + c1) * t + y1
            }));
            self.position += self.step;
        }
        self.position -= 1.0;
    }
}

struct Stream {
    inbound: Resampler<2>,
    outbound: Resampler<4>,
    forward: Arc<dyn RealToComplex<f32>>,
    inverse: Arc<dyn ComplexToReal<f32>>,
    window: Vec<f32>,
    /// Son au taux du modèle, depuis le début de la trame la plus ancienne encore à calculer.
    signal: VecDeque<[f32; 2]>,
    signal_start: u64,
    next_frame: u64,
    /// Spectres des DIM_T dernières trames, au format du modèle : [canal][bin], canaux = G réel, G imaginaire, D réel, D imaginaire.
    frames: VecDeque<Vec<f32>>,
    new_frames: usize,
    next_output_frame: u64,
    /// Somme par recouvrement : instrumental G/D, origine G/D, à partir de l'échantillon `pending_start`.
    pending: VecDeque<[f32; 4]>,
    pending_start: u64,
    ready: Vec<[f32; 4]>,
    input: Vec<f32>,
    output: Vec<f32>,
    scratch_time: Vec<f32>,
    scratch_spectrum: Vec<Complex32>,
}

impl Stream {
    fn new(device_rate: f64) -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        let forward = planner.plan_fft_forward(N_FFT);
        let inverse = planner.plan_fft_inverse(N_FFT);
        let window = (0..N_FFT).map(|index| 0.5 - 0.5 * (std::f32::consts::TAU * index as f32 / N_FFT as f32).cos()).collect();
        let silence = vec![0.0; 4 * DIM_F];
        Self {
            inbound: Resampler::new(device_rate, MODEL_RATE),
            outbound: Resampler::new(MODEL_RATE, device_rate),
            forward,
            inverse,
            window,
            signal: VecDeque::with_capacity(N_FFT * 2),
            signal_start: 0,
            next_frame: 0,
            frames: (0..DIM_T).map(|_| silence.clone()).collect(),
            new_frames: 0,
            next_output_frame: 0,
            pending: VecDeque::new(),
            pending_start: 0,
            ready: Vec::new(),
            input: vec![0.0; 4 * DIM_F * DIM_T],
            output: Vec::new(),
            scratch_time: vec![0.0; N_FFT],
            scratch_spectrum: vec![Complex32::default(); BINS],
        }
    }

    fn feed(&mut self, frame: [f32; 2]) {
        let mut resampled = Vec::with_capacity(2);
        self.inbound.push(frame, &mut |sample| resampled.push(sample));
        for sample in resampled {
            self.signal.push_back(sample);
            self.analyse_ready_frames();
        }
    }

    fn analyse_ready_frames(&mut self) {
        let frame_start = self.next_frame * HOP as u64;
        if self.signal_start + (self.signal.len() as u64) < frame_start + N_FFT as u64 {
            return;
        }
        let offset = (frame_start - self.signal_start) as usize;
        let mut spectrum = vec![0.0; 4 * DIM_F];
        for channel in 0..2 {
            for (index, slot) in self.scratch_time.iter_mut().enumerate() {
                *slot = self.signal[offset + index][channel] * self.window[index];
            }
            if self.forward.process(&mut self.scratch_time, &mut self.scratch_spectrum).is_err() {
                continue;
            }
            for bin in 0..DIM_F {
                spectrum[(channel * 2) * DIM_F + bin] = self.scratch_spectrum[bin].re;
                spectrum[(channel * 2 + 1) * DIM_F + bin] = self.scratch_spectrum[bin].im;
            }
        }
        self.frames.pop_front();
        self.frames.push_back(spectrum);
        self.next_frame += 1;
        self.new_frames += 1;
        let keep_from = self.next_frame * HOP as u64;
        while self.signal_start < keep_from && !self.signal.is_empty() {
            self.signal.pop_front();
            self.signal_start += 1;
        }
    }

    fn due(&self) -> bool {
        self.new_frames >= STEP_FRAMES
    }

    fn infer(&mut self, session: &mut Session) -> ort::Result<()> {
        for (time, frame) in self.frames.iter().enumerate() {
            for (row, value) in frame.iter().enumerate() {
                self.input[row * DIM_T + time] = *value;
            }
        }
        let tensor = Tensor::from_array(([1usize, 4, DIM_F, DIM_T], self.input.clone()))?;
        let outputs = session.run(ort::inputs![tensor])?;
        let (_, values) = outputs[0].try_extract_tensor::<f32>()?;
        self.output.clear();
        self.output.extend_from_slice(values);
        self.new_frames = 0;
        self.synthesise();
        Ok(())
    }

    /// Rend les trames assez anciennes pour que le modèle ait vu FUTURE_FRAMES trames après elles.
    fn synthesise(&mut self) {
        let newest = self.next_frame as i64 - 1;
        let last = newest - FUTURE_FRAMES as i64;
        while (self.next_output_frame as i64) <= last {
            let frame = self.next_output_frame;
            let column = DIM_T as i64 - 1 - (newest - frame as i64);
            if column >= 0 {
                let column = column as usize;
                let original = self.frames[column].clone();
                for channel in 0..2 {
                    let separated = self.column_waveform(channel, column, true, &original);
                    let dry = self.column_waveform(channel, column, false, &original);
                    self.overlap_add(frame, channel, &separated, &dry);
                }
            }
            self.next_output_frame += 1;
        }
        let final_until = self.next_output_frame * HOP as u64;
        while self.pending_start < final_until {
            let Some(mut sample) = self.pending.pop_front() else { break };
            self.pending_start += 1;
            for (index, value) in sample.iter_mut().enumerate() {
                *value /= OVERLAP_GAIN * N_FFT as f32;
                if index < 2 {
                    *value *= COMPENSATE;
                }
            }
            let ready = &mut self.ready;
            self.outbound.push(sample, &mut |resampled| ready.push(resampled));
        }
    }

    fn column_waveform(&mut self, channel: usize, column: usize, separated: bool, original: &[f32]) -> Vec<f32> {
        for bin in 0..DIM_F {
            let (re, im) = if separated {
                (self.output[((channel * 2) * DIM_F + bin) * DIM_T + column], self.output[((channel * 2 + 1) * DIM_F + bin) * DIM_T + column])
            } else {
                (original[(channel * 2) * DIM_F + bin], original[(channel * 2 + 1) * DIM_F + bin])
            };
            self.scratch_spectrum[bin] = Complex32::new(re, im);
        }
        self.scratch_spectrum[DIM_F] = Complex32::default();
        // Les composantes continue et de Nyquist d'un signal réel n'ont pas de partie imaginaire.
        self.scratch_spectrum[0].im = 0.0;
        if self.inverse.process(&mut self.scratch_spectrum, &mut self.scratch_time).is_err() {
            return vec![0.0; N_FFT];
        }
        self.scratch_time.iter().zip(&self.window).map(|(sample, weight)| sample * weight).collect()
    }

    fn overlap_add(&mut self, frame: u64, channel: usize, separated: &[f32], dry: &[f32]) {
        let start = frame * HOP as u64;
        let end = start + N_FFT as u64;
        while self.pending_start + (self.pending.len() as u64) < end {
            self.pending.push_back([0.0; 4]);
        }
        for index in 0..N_FFT {
            let position = start + index as u64;
            if position < self.pending_start {
                continue;
            }
            let slot = &mut self.pending[(position - self.pending_start) as usize];
            slot[channel] += separated[index];
            slot[2 + channel] += dry[index];
        }
    }

    fn drain(&mut self, separated: &mut Producer<[f32; 4]>) {
        for frame in self.ready.drain(..) {
            if separated.push(frame).is_err() {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn analysis_then_synthesis_gives_back_the_input() {
        // Sans modèle : la sortie « séparée » reçoit le spectre d'origine. Le chemin entier doit rendre le son.
        let mut stream = Stream::new(MODEL_RATE);
        let tone = |index: usize| 0.3 * (index as f32 * std::f32::consts::TAU * 440.0 / MODEL_RATE as f32).sin();
        for index in 0..(MODEL_RATE as usize * 3) {
            stream.feed([tone(index), -tone(index)]);
            if stream.due() {
                stream.output = vec![0.0; 4 * DIM_F * DIM_T];
                for (time, frame) in stream.frames.iter().enumerate() {
                    for (row, value) in frame.iter().enumerate() {
                        stream.output[row * DIM_T + time] = *value;
                    }
                }
                stream.new_frames = 0;
                stream.synthesise();
            }
        }
        let rendered: Vec<[f32; 4]> = stream.ready.clone();
        assert!(rendered.len() > MODEL_RATE as usize);
        // Le début est partiel (moins de trames recouvrantes) : on regarde après une seconde.
        let tail = &rendered[MODEL_RATE as usize / 2..rendered.len() - 10];
        let peak = tail.iter().map(|frame| frame[2].abs()).fold(0.0, f32::max);
        assert!((peak - 0.3).abs() < 0.02, "crête : {peak}");
        let mismatch = tail.iter().map(|frame| (frame[0] / COMPENSATE - frame[2]).abs()).fold(0.0, f32::max);
        assert!(mismatch < 1e-3, "écart : {mismatch}");
    }

    /// `KARAOKE_MODEL=/chemin/modele.onnx cargo test -- --ignored separator_keeps_up`
    #[test]
    #[ignore]
    fn separator_keeps_up_in_real_time() {
        let model = std::env::var("KARAOKE_MODEL").expect("KARAOKE_MODEL");
        let rate = 48_000.0;
        let (separator, mut ports) = Separator::start(Path::new(&model), rate);
        while !separator.control.is_ready() {
            assert!(!separator.control.has_failed());
            thread::sleep(Duration::from_millis(50));
        }
        let mut seed = 1u32;
        let started = std::time::Instant::now();
        let mut received = 0usize;
        for second in 0..8 {
            for _ in 0..48_000 {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                let sample = (seed as f32 / u32::MAX as f32 - 0.5) * 0.2;
                while ports.captured.push([sample, sample]).is_err() {
                    thread::sleep(Duration::from_millis(1));
                }
            }
            let deadline = started + Duration::from_secs(second + 1);
            while std::time::Instant::now() < deadline {
                while ports.separated.pop().is_ok() {
                    received += 1;
                }
                thread::sleep(Duration::from_millis(5));
            }
        }
        println!("reçu {received} trames en 8 s, dernier passage {} ms", separator.control.run_millis());
        assert!(received > 48_000 * 5, "{received}");
    }

    #[test]
    fn resampler_keeps_the_rate() {
        let mut resampler = Resampler::<2>::new(48_000.0, 44_100.0);
        let mut count = 0;
        for _ in 0..48_000 {
            resampler.push([0.1, 0.1], &mut |_| count += 1);
        }
        assert!((count as i64 - 44_100).abs() <= 2, "{count}");
    }
}

