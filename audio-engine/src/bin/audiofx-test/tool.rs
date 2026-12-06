//! Essai du moteur sur une app en cours de lecture : démarre, affiche l'activité chaque seconde, s'arrête proprement.

use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use audiofx::{Engine, Params, find_audio_pids, list_audio_processes};

const USAGE: &str = "usage : audiofx-test [--list] [--app-pid <pid> | --pid <pid>...] [--bass <dB>] [--reverb <0..1>] \
[--echo <0..1>] [--pan8d <0..1>] [--lowpass <0..1>] [--vinyl <0..1>] [--punch <0..1>] [--karaoke <0..1>] [--lofi <0..1>] [--width <-1..1>] [--seconds <durée>]";
const DEFAULT_SECONDS: u64 = 30;
const REPORT_INTERVAL: Duration = Duration::from_secs(1);
const INTERRUPT_POLL: Duration = Duration::from_millis(50);

static INTERRUPTED: AtomicBool = AtomicBool::new(false);

extern "C" fn interrupt(_signal: libc::c_int) {
    INTERRUPTED.store(true, Ordering::Relaxed);
}

struct Options {
    list: bool,
    app_pid: Option<i32>,
    pids: Vec<i32>,
    params: Params,
    seconds: u64,
}

fn parse(arguments: impl Iterator<Item = String>) -> Result<Options, String> {
    let mut options = Options { list: false, app_pid: None, pids: Vec::new(), params: Params::default(), seconds: DEFAULT_SECONDS };
    let mut arguments = arguments.peekable();
    while let Some(flag) = arguments.next() {
        if flag == "--list" {
            options.list = true;
            continue;
        }
        let value = arguments.next().ok_or_else(|| format!("valeur manquante après {flag}"))?;
        let invalid = || format!("valeur invalide pour {flag} : {value}");
        match flag.as_str() {
            "--app-pid" => options.app_pid = Some(value.parse().map_err(|_| invalid())?),
            "--pid" => options.pids.push(value.parse().map_err(|_| invalid())?),
            "--seconds" => options.seconds = value.parse().map_err(|_| invalid())?,
            "--bass" => options.params.bass_db = value.parse().map_err(|_| invalid())?,
            "--reverb" => options.params.reverb = value.parse().map_err(|_| invalid())?,
            "--echo" => options.params.echo = value.parse().map_err(|_| invalid())?,
            "--pan8d" => options.params.pan8d = value.parse().map_err(|_| invalid())?,
            "--lowpass" => options.params.lowpass = value.parse().map_err(|_| invalid())?,
            "--karaoke" => options.params.karaoke = value.parse().map_err(|_| invalid())?,
            "--lofi" => options.params.lofi = value.parse().map_err(|_| invalid())?,
            "--width" => options.params.width = value.parse().map_err(|_| invalid())?,
            "--punch" => options.params.punch = value.parse().map_err(|_| invalid())?,
            "--vinyl" => options.params.vinyl = value.parse().map_err(|_| invalid())?,
            _ => return Err(format!("option inconnue : {flag}")),
        }
    }
    Ok(options)
}

fn list() -> Result<(), String> {
    let processes = list_audio_processes().map_err(|error| error.to_string())?;
    println!("{} processus audio connus de Core Audio :", processes.len());
    for process in processes {
        let state = if process.is_playing { "joue" } else { "muet" };
        println!("  pid {:>6}  {state}  {}", process.pid, process.bundle_id);
    }
    Ok(())
}

fn run(options: Options) -> Result<(), String> {
    if options.list {
        list()?;
    }
    let pids = match options.app_pid {
        Some(app_pid) => {
            let found = find_audio_pids(app_pid);
            println!("processus audio rattachés à l'app {app_pid} : {found:?}");
            found
        }
        None => options.pids,
    };
    if pids.is_empty() {
        return if options.list { Ok(()) } else { Err(format!("aucun processus à capter\n{USAGE}")) };
    }

    println!("démarrage du moteur sur {pids:?} (une demande d'autorisation macOS peut apparaître)");
    let requested = Instant::now();
    let engine = Engine::start(&pids, options.params).map_err(|error| error.to_string())?;
    println!("moteur démarré en {} ms : {} Hz", requested.elapsed().as_millis(), engine.stats().sample_rate);

    let started = Instant::now();
    let mut next_report = REPORT_INTERVAL;
    while started.elapsed() < Duration::from_secs(options.seconds) && !INTERRUPTED.load(Ordering::Relaxed) {
        thread::sleep(INTERRUPT_POLL);
        if started.elapsed() < next_report {
            continue;
        }
        next_report += REPORT_INTERVAL;
        let stats = engine.stats();
        println!(
            "{:>3} s  trames {:>9}  crête entrée {:.4}  crête sortie {:.4}  charge {:.2} %  retard ajouté {:.1} ms  reconstructions {}",
            started.elapsed().as_secs(),
            stats.frames_processed,
            stats.input_peak,
            stats.output_peak,
            stats.processing_load * 100.0,
            stats.added_latency_seconds * 1e3,
            stats.rebuilds,
        );
        if let Some(failure) = engine.failure() {
            println!("       reconstruction en échec : {failure}");
        }
    }

    drop(engine);
    println!("moteur arrêté, le son de l'app est rendu à la sortie normale");
    Ok(())
}

pub fn main() -> ExitCode {
    // SAFETY: le gestionnaire ne fait qu'écrire dans un atomique, opération permise dans un gestionnaire de signal.
    unsafe {
        libc::signal(libc::SIGINT, interrupt as extern "C" fn(libc::c_int) as libc::sighandler_t);
        libc::signal(libc::SIGTERM, interrupt as extern "C" fn(libc::c_int) as libc::sighandler_t);
    }
    match parse(std::env::args().skip(1)).and_then(run) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("erreur : {message}");
            ExitCode::FAILURE
        }
    }
}
