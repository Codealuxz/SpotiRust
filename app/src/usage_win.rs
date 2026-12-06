//! Windows : mémoire et processeur de l'app et des processus WebView2 qu'elle a lancés.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Instant;
use std::{fs, path::Path, process, thread};

use serde_json::{Value, json};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
use windows::Win32::System::ProcessStatus::{EmptyWorkingSet, GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

const FULL_LOAD: f64 = 100.0;
const MAX_DEPTH: usize = 12;
// Les temps processeur de Windows sont comptés par pas de 100 nanosecondes.
const TICK_NANOS: u64 = 100;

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
    let size = |folder: Option<std::path::PathBuf>| folder.map_or(0, |path| folder_size(&path, 0));
    // WebView2 range son cache avec ses données : les deux sont comptés ensemble.
    let data = crate::paths::data_dir();
    let model = crate::karaoke_model::disk_size();
    let responses = size(data.as_ref().map(|data| data.join("api-cache")))
        + data.as_ref().and_then(|data| std::fs::metadata(data.join("liked-index.json")).ok()).map_or(0, |meta| meta.len());
    let settings = size(data).saturating_sub(model + responses);
    json!({ "cache": 0, "web": size(crate::paths::web_data_dir()), "responses": responses, "model": model, "settings": settings })
}

/// Identifiants de l'app et de tous les processus qui en descendent.
fn family(own: u32) -> HashSet<u32> {
    let mut links: Vec<(u32, u32)> = Vec::new();
    // SAFETY: l'instantané est un handle valide jusqu'à `CloseHandle` ; `entry` annonce sa taille comme l'API l'exige.
    unsafe {
        if let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
            while more {
                links.push((entry.th32ProcessID, entry.th32ParentProcessID));
                more = Process32NextW(snapshot, &mut entry).is_ok();
            }
            // Un échec ici ne laisse qu'un handle ouvert jusqu'à la fin du processus.
            let _ = CloseHandle(snapshot);
        }
    }
    let mut tree = HashSet::from([own]);
    loop {
        let children: Vec<u32> = links.iter().filter(|(pid, parent)| tree.contains(parent) && !tree.contains(pid)).map(|(pid, _)| *pid).collect();
        if children.is_empty() {
            return tree;
        }
        tree.extend(children);
    }
}

fn ticks(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

/// Mémoire résidente (octets) et temps processeur cumulé (nanosecondes).
fn process_usage(pid: u32) -> Option<(u64, u64)> {
    // SAFETY: le handle n'est utilisé qu'entre son ouverture et sa fermeture ; les structures ont la taille annoncée.
    unsafe {
        let handle: HANDLE = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut counters = PROCESS_MEMORY_COUNTERS::default();
        let memory = GetProcessMemoryInfo(handle, &mut counters, size_of::<PROCESS_MEMORY_COUNTERS>() as u32).is_ok();
        let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        let times = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).is_ok();
        // Un échec ici ne laisse qu'un handle ouvert jusqu'à la fin du processus.
        let _ = CloseHandle(handle);
        (memory && times).then(|| (counters.WorkingSetSize as u64, (ticks(kernel) + ticks(user)) * TICK_NANOS))
    }
}

// Temps processeur déjà consommé par chaque processus au relevé précédent : la charge est l'écart entre deux relevés.
struct CpuSample {
    at: Instant,
    spent: HashMap<u32, u64>,
}

static LAST_SAMPLE: Mutex<Option<CpuSample>> = Mutex::new(None);

fn processes() -> Value {
    let own = process::id();
    let now = Instant::now();
    let mut previous = LAST_SAMPLE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let elapsed = previous.as_ref().map(|sample| now.duration_since(sample.at).as_nanos() as f64).filter(|nanos| *nanos > 0.0);
    let mut spent_now = HashMap::new();
    // L'app d'un côté, la vue web de l'autre : Windows ne dit pas simplement le rôle de chaque processus WebView2.
    let mut kinds: [(&str, u64, f64, u32); 2] = [("app", 0, 0.0, 0), ("web", 0, 0.0, 0)];
    for pid in family(own) {
        let Some((memory, spent)) = process_usage(pid) else { continue };
        let before = previous.as_ref().and_then(|sample| sample.spent.get(&pid).copied());
        let load = match (elapsed, before) {
            (Some(elapsed), Some(before)) => spent.saturating_sub(before) as f64 / elapsed * FULL_LOAD,
            _ => 0.0,
        };
        spent_now.insert(pid, spent);
        let entry = &mut kinds[usize::from(pid != own)];
        entry.1 += memory;
        entry.2 += load;
        entry.3 += 1;
    }
    *previous = Some(CpuSample { at: now, spent: spent_now });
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

fn memory_total() -> Option<u64> {
    let mut status = MEMORYSTATUSEX { dwLength: size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    // SAFETY: la structure annonce sa taille, l'appel ne fait que la remplir.
    unsafe { GlobalMemoryStatusEx(&mut status) }.ok()?;
    Some(status.ullTotalPhys)
}

pub fn live_report() -> Value {
    let mut report = processes();
    // La charge de la carte graphique demande les compteurs de performance de Windows : elle n'est pas relevée.
    report["gpuLoad"] = Value::Null;
    report["memoryTotal"] = memory_total().map_or(Value::Null, Value::from);
    report["cores"] = Value::from(thread::available_parallelism().map_or(1, usize::from));
    report
}

/// Fenêtre masquée : les pages que l'app n'utilise plus sont rendues au système.
pub fn release_memory() {
    // SAFETY: n'agit que sur le processus courant et ne touche à aucune donnée vivante ; un refus ne change rien.
    let _ = unsafe { EmptyWorkingSet(GetCurrentProcess()) };
}
