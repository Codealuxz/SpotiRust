use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use std::{env, fs, path::Path, path::PathBuf, process, process::Command, ptr, thread};

use serde_json::{json, Value};

use crate::config::{APP_NAME, KEYCHAIN_SERVICE as BUNDLE_ID};

// La liste des processus peut grandir entre le comptage et la lecture.
const PID_MARGIN: usize = 32;
const FULL_LOAD: f64 = 100.0;
const IOREG_PATH: &str = "/usr/sbin/ioreg";
const GPU_KEY: &str = "\"Device Utilization %\"=";
const SYSCTL_PATH: &str = "/usr/sbin/sysctl";
const KINDS: [&str; 6] = ["app", "audio", "web", "gpu", "network", "other"];
/// Fils du moteur audio dans le processus de l'app : le pilote, la capture, la séparation du karaoké et les fils de Core Audio.
const AUDIO_ROW_MIN_BYTES: u64 = 5 * 1024 * 1024;
const AUDIO_THREADS: [&str; 3] = ["audiofx", "karaoke", "com.apple.audio"];
const MAX_DEPTH: usize = 12;

unsafe extern "C" {
    // Le processus dont dépend un autre : c'est ce lien qui rattache les processus WebKit à l'app, comme dans le Moniteur d'activité.
    fn responsibility_get_pid_responsible_for_pid(pid: i32) -> i32;
    fn mach_timebase_info(info: *mut ClockRatio) -> i32;
    static mach_task_self_: libc::mach_port_t;
    fn mach_port_deallocate(task: libc::mach_port_t, name: libc::mach_port_t) -> libc::kern_return_t;
}

#[repr(C)]
struct ClockRatio {
    numer: u32,
    denom: u32,
}

fn belongs_to_app(pid: i32, own: i32) -> bool {
    pid == own || unsafe { responsibility_get_pid_responsible_for_pid(pid) } == own
}

fn folder_size(path: &Path, depth: usize) -> u64 {
    let Ok(entries) = fs::read_dir(path) else { return 0 };
    entries
        .flatten()
        .map(|entry| match entry.metadata() {
            Ok(meta) if meta.is_dir() && depth < MAX_DEPTH => folder_size(&entry.path(), depth + 1),
            Ok(meta) if meta.is_file() => meta.len(),
            _ => 0,
        })
        .sum()
}

pub fn disk_report() -> Value {
    let Some(library) = env::var_os("HOME").map(|home| PathBuf::from(home).join("Library")) else {
        return json!({});
    };
    let data = library.join("Application Support").join(APP_NAME);
    let model = crate::karaoke_model::disk_size();
    let responses = folder_size(&data.join("api-cache"), 0) + fs::metadata(data.join("liked-index.json")).map_or(0, |meta| meta.len());
    // Le modèle range sa version compilée dans les caches : elle est comptée avec lui, pas avec les pochettes.
    let cache = folder_size(&library.join("Caches").join(BUNDLE_ID), 0).saturating_sub(crate::karaoke_model::compiled_size());
    let settings = folder_size(&data, 0).saturating_sub(model.saturating_sub(crate::karaoke_model::compiled_size()) + responses);
    json!({
        "cache": cache,
        "web": folder_size(&library.join("WebKit").join(BUNDLE_ID), 0),
        "responses": responses,
        "model": model,
        "settings": settings,
    })
}

// Rôle d'un processus d'après son nom : l'app elle-même, puis les assistants WebKit.
fn kind_of(pid: i32, own: i32, name: &str) -> &'static str {
    if pid == own {
        "app"
    } else if name.contains("WebKit.GPU") {
        "gpu"
    } else if name.contains("WebKit.Networking") {
        "network"
    } else if name.contains("WebKit.WebContent") {
        "web"
    } else {
        "other"
    }
}

// Temps processeur déjà consommé par chaque processus au relevé précédent : la charge est l'écart entre deux relevés.
struct CpuSample {
    at: Instant,
    spent: HashMap<i32, u64>,
    audio: u64,
}

/// Temps processeur cumulé (nanosecondes) des fils du moteur audio, lus un par un dans l'app.
fn audio_threads_spent() -> u64 {
    let mut threads: libc::thread_act_array_t = ptr::null_mut();
    let mut count: libc::mach_msg_type_number_t = 0;
    // SAFETY: port de l'app elle-même, posé par le système au lancement et jamais modifié.
    let task = unsafe { mach_task_self_ };
    // SAFETY: pointeurs valides vers des variables locales ; le noyau remplit la liste et son nombre.
    if unsafe { libc::task_threads(task, &mut threads, &mut count) } != libc::KERN_SUCCESS || threads.is_null() {
        return 0;
    }
    let mut spent = 0u64;
    for index in 0..count as usize {
        // SAFETY: le noyau a rendu `count` fils dans la liste.
        let thread = unsafe { *threads.add(index) };
        // SAFETY: structure de données brutes, valide remplie de zéros.
        let mut info: libc::thread_extended_info = unsafe { std::mem::zeroed() };
        let mut size = libc::THREAD_EXTENDED_INFO_COUNT;
        // SAFETY: `info` a la taille annoncée par `size` pour cette variante.
        let status = unsafe { libc::thread_info(thread, libc::THREAD_EXTENDED_INFO as u32, (&raw mut info).cast(), &mut size) };
        if status == libc::KERN_SUCCESS {
            let name: Vec<u8> = info.pth_name.iter().take_while(|byte| **byte != 0).map(|byte| *byte as u8).collect();
            let name = String::from_utf8_lossy(&name);
            if AUDIO_THREADS.iter().any(|prefix| name.starts_with(prefix)) {
                spent += info.pth_user_time + info.pth_system_time;
            }
        }
        // SAFETY: chaque fil rendu tient un droit sur son port, à rendre.
        unsafe { mach_port_deallocate(task, thread) };
    }
    // SAFETY: la liste a été allouée par le noyau dans l'espace de l'app, de cette taille.
    unsafe { libc::vm_deallocate(task, threads as libc::vm_address_t, count as usize * size_of::<libc::thread_act_t>()) };
    spent
}

static LAST_SAMPLE: Mutex<Option<CpuSample>> = Mutex::new(None);

// Les compteurs du noyau sont en unités d'horloge machine, différentes de la nanoseconde sur Apple Silicon.
fn clock_ratio() -> (u64, u64) {
    static RATIO: OnceLock<(u64, u64)> = OnceLock::new();
    *RATIO.get_or_init(|| {
        let mut info = ClockRatio { numer: 0, denom: 0 };
        // SAFETY: `info` est une structure valide que l'appel remplit.
        let status = unsafe { mach_timebase_info(&mut info) };
        if status == 0 && info.denom != 0 { (u64::from(info.numer), u64::from(info.denom)) } else { (1, 1) }
    })
}

fn all_pids() -> Vec<i32> {
    // SAFETY: sans tampon, l'appel ne fait que compter les processus.
    let count = unsafe { libc::proc_listallpids(ptr::null_mut(), 0) };
    if count <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0i32; count as usize + PID_MARGIN];
    let bytes = (pids.len() * size_of::<i32>()) as libc::c_int;
    // SAFETY: le tampon fait exactement `bytes` octets inscriptibles.
    let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    pids.truncate(filled.max(0) as usize);
    pids
}

fn process_path(pid: i32) -> String {
    let mut buffer = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: le tampon fait la taille annoncée.
    let length = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    String::from_utf8_lossy(&buffer[..length.clamp(0, buffer.len() as i32) as usize]).into_owned()
}

// Mémoire résidente (octets) et temps processeur cumulé (nanosecondes), lus sans lancer de programme.
fn process_usage(pid: i32) -> Option<(u64, u64)> {
    // SAFETY: structure de données brutes, valide remplie de zéros.
    let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
    // SAFETY: `info` a la taille attendue par la variante V2 demandée.
    let status = unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, (&raw mut info).cast()) };
    if status != 0 {
        return None;
    }
    let (numer, denom) = clock_ratio();
    let spent = (u128::from(info.ri_user_time + info.ri_system_time) * u128::from(numer) / u128::from(denom)) as u64;
    // L'empreinte est la mémoire que montre le Moniteur d'activité, carte graphique comprise.
    Some((info.ri_phys_footprint, spent))
}

fn processes() -> Value {
    let own = process::id() as i32;
    let now = Instant::now();
    let mut previous = LAST_SAMPLE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let elapsed = previous.as_ref().map(|sample| now.duration_since(sample.at).as_nanos() as f64).filter(|nanos| *nanos > 0.0);
    let mut spent_now = HashMap::new();
    let mut kinds: Vec<(&str, u64, f64, u32)> = KINDS.iter().map(|kind| (*kind, 0, 0.0, 0)).collect();
    for pid in all_pids() {
        if !belongs_to_app(pid, own) {
            continue;
        }
        let Some((memory, spent)) = process_usage(pid) else { continue };
        let before = previous.as_ref().and_then(|sample| sample.spent.get(&pid).copied());
        let load = match (elapsed, before) {
            (Some(elapsed), Some(before)) => spent.saturating_sub(before) as f64 / elapsed * FULL_LOAD,
            _ => 0.0,
        };
        spent_now.insert(pid, spent);
        let kind = kind_of(pid, own, &process_path(pid));
        if let Some(entry) = kinds.iter_mut().find(|entry| entry.0 == kind) {
            entry.1 += memory;
            entry.2 += load;
            entry.3 += 1;
        }
    }
    // Le moteur audio vit dans le processus de l'app : sa part est retirée de celle de l'app.
    let audio_spent = audio_threads_spent();
    let audio_load = match (elapsed, previous.as_ref()) {
        (Some(elapsed), Some(sample)) => audio_spent.saturating_sub(sample.audio) as f64 / elapsed * FULL_LOAD,
        _ => 0.0,
    };
    let audio_memory = audiofx::karaoke_memory();
    // Le moteur seul pèse peu : il n'a sa ligne que quand le karaoké le rend visible.
    if audio_memory > AUDIO_ROW_MIN_BYTES
        && let Some(app) = kinds.iter().position(|entry| entry.0 == "app")
        && kinds[app].3 > 0
    {
        let audio_memory = audio_memory.min(kinds[app].1);
        let audio_load = audio_load.min(kinds[app].2);
        kinds[app].1 -= audio_memory;
        kinds[app].2 -= audio_load;
        if let Some(audio) = kinds.iter_mut().find(|entry| entry.0 == "audio") {
            *audio = ("audio", audio_memory, audio_load, 1);
        }
    }
    *previous = Some(CpuSample { at: now, spent: spent_now, audio: audio_spent });
    drop(previous);
    let list: Vec<Value> = kinds
        .iter()
        .filter(|entry| entry.3 > 0)
        .map(|(kind, memory, cpu, count)| json!({ "kind": kind, "memory": memory, "cpu": cpu, "count": count }))
        .collect();
    json!({
        "memory": kinds.iter().map(|entry| entry.1).sum::<u64>(),
        "cpu": kinds.iter().map(|entry| entry.2).sum::<f64>(),
        "processes": kinds.iter().map(|entry| entry.3).sum::<u32>(),
        "list": list,
    })
}

// La mémoire installée ne change pas : elle n'est demandée qu'une fois.
fn memory_total() -> Option<u64> {
    static TOTAL: OnceLock<Option<u64>> = OnceLock::new();
    *TOTAL.get_or_init(|| {
        let output = Command::new(SYSCTL_PATH).args(["-n", "hw.memsize"]).output().ok()?;
        String::from_utf8_lossy(&output.stdout).trim().parse().ok()
    })
}

// Charge de la carte graphique pour tout le Mac : macOS ne donne pas ce chiffre par app.
fn gpu_load() -> Option<u64> {
    let output = Command::new(IOREG_PATH).args(["-r", "-d", "1", "-c", "IOAccelerator"]).output().ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let rest = &text[text.find(GPU_KEY)? + GPU_KEY.len()..];
    rest.chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok()
}

pub fn live_report() -> Value {
    let mut report = processes();
    report["gpuLoad"] = gpu_load().map_or(Value::Null, Value::from);
    report["memoryTotal"] = memory_total().map_or(Value::Null, Value::from);
    report["cores"] = Value::from(thread::available_parallelism().map_or(1, usize::from));
    report
}

unsafe extern "C" {
    fn malloc_zone_pressure_relief(zone: *mut libc::c_void, goal: usize) -> usize;
}

/// Fenêtre masquée : les pages libérées mais gardées par l'allocateur sont rendues au système.
pub fn release_memory() {
    // Zone nulle et objectif nul : toutes les zones, autant que possible. L'appel ne touche à aucune donnée vivante.
    unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
}
