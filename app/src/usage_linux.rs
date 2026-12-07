//! Linux : mémoire de la coque seule. Chrome tourne à part, ses processus ne sont pas comptés.

use std::{fs, path::Path, thread};

use serde_json::{Value, json};

const MAX_DEPTH: usize = 12;
const KIB: u64 = 1024;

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
    let data = crate::paths::data_dir();
    let model = crate::karaoke_model::disk_size();
    let responses = size(data.as_ref().map(|data| data.join("api-cache")))
        + data.as_ref().and_then(|data| fs::metadata(data.join("liked-index.json")).ok()).map_or(0, |meta| meta.len());
    let settings = size(data).saturating_sub(model + responses);
    json!({ "cache": 0, "web": size(crate::paths::web_data_dir()), "responses": responses, "model": model, "settings": settings })
}

/// Valeur en kio d'une ligne « Clé:   123 kB » de /proc.
fn proc_kib(file: &str, key: &str) -> Option<u64> {
    let text = fs::read_to_string(file).ok()?;
    let line = text.lines().find(|line| line.starts_with(key))?;
    line[key.len()..].split_whitespace().next()?.parse().ok()
}

pub fn live_report() -> Value {
    let memory = proc_kib("/proc/self/status", "VmRSS:").map_or(0, |kib| kib * KIB);
    json!({
        "memory": memory,
        "cpu": 0.0,
        "processes": 1,
        "list": [{ "kind": "app", "memory": memory, "cpu": 0.0, "count": 1 }],
        "gpuLoad": Value::Null,
        "memoryTotal": proc_kib("/proc/meminfo", "MemTotal:").map_or(Value::Null, |kib| Value::from(kib * KIB)),
        "cores": thread::available_parallelism().map_or(1, usize::from),
    })
}

pub fn release_memory() {}
