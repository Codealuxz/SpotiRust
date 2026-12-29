//! Plugins de l'utilisateur : un dossier par plugin dans `<données>/plugins`, décrit par `plugin.json`.
//! Un plugin peut apporter un effet audio (WebAssembly, joué dans le moteur), un script et une feuille de style
//! (chargés dans l'interface). Le dossier est surveillé : un fichier modifié est rechargé aussitôt.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime};

use audiofx::{CompiledEffect, PluginSpec, PluginValues};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::paths;

const FOLDER: &str = "plugins";
const MANIFEST: &str = "plugin.json";
const PLATFORMS: [&str; 2] = ["desktop", "mobile"];
const STATE_FILE: &str = "plugins.json";
const SCAN_EVERY: Duration = Duration::from_millis(1200);
const MANIFEST_LIMIT: u64 = 64 * 1024;
const EFFECT_LIMIT: u64 = 16 * 1024 * 1024;
const ID_LIMIT: usize = 48;
/// Fichiers qu'un plugin peut servir à l'interface ; le reste de son dossier (sources, `target/`) reste privé.
pub(crate) const SERVED: [(&str, &str); 9] = [
    ("js", "text/javascript; charset=utf-8"),
    ("mjs", "text/javascript; charset=utf-8"),
    ("css", "text/css; charset=utf-8"),
    ("json", "application/json"),
    ("svg", "image/svg+xml"),
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("webp", "image/webp"),
    ("woff2", "font/woff2"),
];

#[derive(Deserialize, Clone)]
struct Manifest {
    id: String,
    name: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    description: String,
    /// Chemin du `.wasm`, relatif au dossier du plugin.
    #[serde(default)]
    effect: Option<String>,
    #[serde(default)]
    script: Option<String>,
    #[serde(default)]
    style: Option<String>,
    #[serde(default)]
    homepage: Option<String>,
    /// Images du plugin, relatives à son dossier : pictogramme carré et grande image de la Boutique.
    #[serde(default)]
    icon: Option<String>,
    #[serde(default)]
    image: Option<String>,
    /// Où le plugin fonctionne (« desktop », « mobile ») ; sans le champ, partout.
    #[serde(default)]
    platforms: Option<Vec<String>>,
}

/// Compatibilité lue dans une fiche : toujours une liste, dans l'ordre. Un champ absent ou vide vaut « partout ».
pub(crate) fn platforms(declared: &Value) -> Vec<&'static str> {
    let listed = declared.as_array();
    let kept: Vec<&'static str> = PLATFORMS.into_iter().filter(|name| listed.is_none_or(|list| list.iter().any(|entry| entry == name))).collect();
    if kept.is_empty() { PLATFORMS.to_vec() } else { kept }
}

/// Notes publiées par l'effet d'un plugin activé, pour le trackpad.
pub struct Voice {
    pub tones: [[f32; 2]; 2],
    pub level: f32,
    pub tick: f32,
}

pub fn voice(id: &str) -> Option<Voice> {
    let registry = lock();
    if !registry.saved.get(id)?.enabled {
        return None;
    }
    let effect = registry.entries.get(id)?.effect.as_ref()?;
    let values = effect.values.outputs();
    let read = |name: &str| effect.outputs.iter().position(|output| output["id"] == name).and_then(|index| values.get(index).copied());
    Some(Voice { tones: [[read("hz1")?, read("amp1")?], [read("hz2")?, read("amp2")?]], level: read("level")?, tick: read("tick")? })
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct Saved {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    values: BTreeMap<String, f32>,
    /// Place choisie sur la page Effets : les effets sont joués dans cet ordre.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    position: Option<u32>,
}

struct Effect {
    compiled: Arc<CompiledEffect>,
    params: Vec<Value>,
    outputs: Vec<Value>,
    values: Arc<PluginValues>,
}

struct Entry {
    manifest: Manifest,
    folder: PathBuf,
    fingerprint: u128,
    effect: Option<Effect>,
    error: Option<String>,
    /// Change à chaque rechargement : l'interface s'en sert pour recharger le script sans cache.
    revision: u64,
}

struct Registry {
    dir: Option<PathBuf>,
    entries: BTreeMap<String, Entry>,
    saved: BTreeMap<String, Saved>,
    dirty: bool,
    revision: u64,
}

type OnChange = Box<dyn Fn(Value, Vec<PluginSpec>) + Send + Sync>;

static REGISTRY: OnceLock<Arc<Mutex<Registry>>> = OnceLock::new();
static ON_CHANGE: OnceLock<OnChange> = OnceLock::new();

fn registry() -> &'static Arc<Mutex<Registry>> {
    REGISTRY.get_or_init(|| {
        let dir = paths::data_dir().map(|data| data.join(FOLDER));
        let saved = paths::data_dir()
            .and_then(|data| std::fs::read(data.join(STATE_FILE)).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Arc::new(Mutex::new(Registry { dir, entries: BTreeMap::new(), saved, dirty: false, revision: 0 }))
    })
}

fn lock() -> std::sync::MutexGuard<'static, Registry> {
    registry().lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Démarre la surveillance du dossier. `on_change` reçoit la liste pour l'interface et la rangée d'effets pour le moteur.
pub fn start(on_change: impl Fn(Value, Vec<PluginSpec>) + Send + Sync + 'static) {
    if ON_CHANGE.set(Box::new(on_change)).is_err() {
        return;
    }
    if let Some(dir) = lock().dir.clone()
        && let Err(error) = std::fs::create_dir_all(&dir)
    {
        eprintln!("[plugins] dossier impossible à créer : {error}");
    }
    thread::spawn(|| {
        loop {
            let changed = scan();
            save_if_dirty();
            if changed {
                publish();
            }
            thread::sleep(SCAN_EVERY);
        }
    });
}

pub fn folder() -> Option<PathBuf> {
    lock().dir.clone()
}

pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= ID_LIMIT && id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' || byte == b'_')
}

/// Chemin d'un fichier du plugin, refusé s'il sort de son dossier (`..`, lien vers ailleurs).
fn inside(folder: &Path, relative: &str) -> Option<PathBuf> {
    let root = folder.canonicalize().ok()?;
    let path = root.join(relative).canonicalize().ok()?;
    path.starts_with(&root).then_some(path)
}

fn stamp(path: &Path) -> u128 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map_or(0, |time| time.as_nanos())
}

/// Identifiant déclaré par le `plugin.json` d'un dossier.
pub(crate) fn declared_id(folder: &Path) -> Result<String, String> {
    read_manifest(folder).map(|manifest| manifest.id)
}

fn read_manifest(folder: &Path) -> Result<Manifest, String> {
    let path = folder.join(MANIFEST);
    let size = std::fs::metadata(&path).map_err(|_| "plugin.json absent".to_string())?.len();
    if size > MANIFEST_LIMIT {
        return Err("plugin.json trop gros".into());
    }
    let bytes = std::fs::read(&path).map_err(|error| format!("plugin.json illisible : {error}"))?;
    let manifest: Manifest = serde_json::from_slice(&bytes).map_err(|error| format!("plugin.json invalide : {error}"))?;
    if !valid_id(&manifest.id) {
        return Err(format!("identifiant « {} » refusé : minuscules, chiffres, - et _ seulement", manifest.id));
    }
    Ok(manifest)
}

fn fingerprint(folder: &Path, manifest: Option<&Manifest>) -> u128 {
    let mut total = stamp(&folder.join(MANIFEST));
    if let Some(manifest) = manifest {
        for file in [&manifest.effect, &manifest.script, &manifest.style, &manifest.icon, &manifest.image].into_iter().flatten() {
            total = total.wrapping_mul(31).wrapping_add(stamp(&folder.join(file)));
        }
    }
    total
}

fn load_effect(folder: &Path, file: &str) -> Result<(Arc<CompiledEffect>, Vec<Value>, Vec<Value>), String> {
    let path = inside(folder, file).ok_or_else(|| format!("effet « {file} » introuvable (compilé ?)"))?;
    let size = std::fs::metadata(&path).map_err(|error| error.to_string())?.len();
    if size > EFFECT_LIMIT {
        return Err("effet trop gros (16 Mo au plus)".into());
    }
    let bytes = std::fs::read(&path).map_err(|error| format!("effet illisible : {error}"))?;
    let compiled = CompiledEffect::compile(&bytes).map_err(|error| error.0)?;
    let description: Value = serde_json::from_str(&compiled.description).map_err(|error| format!("réglages illisibles : {error}"))?;
    let params = description.get("params").and_then(Value::as_array).cloned().unwrap_or_default();
    let outputs = description.get("outputs").and_then(Value::as_array).cloned().unwrap_or_default();
    Ok((Arc::new(compiled), params, outputs))
}

/// `clamp` panique si le plugin déclare un minimum au-dessus du maximum : ici, le maximum l'emporte.
fn bounded(value: f32, min: f32, max: f32) -> f32 {
    value.max(min).min(max)
}

fn param_value(param: &Value, saved: Option<&Saved>) -> f32 {
    let id = param.get("id").and_then(Value::as_str).unwrap_or_default();
    let default = param.get("default").and_then(Value::as_f64).unwrap_or(0.0) as f32;
    let min = param.get("min").and_then(Value::as_f64).unwrap_or(f64::MIN) as f32;
    let max = param.get("max").and_then(Value::as_f64).unwrap_or(f64::MAX) as f32;
    saved.and_then(|saved| saved.values.get(id)).copied().filter(|value| value.is_finite()).map_or(default, |value| bounded(value, min, max))
}

fn build_entry(folder: &Path, saved: &BTreeMap<String, Saved>, revision: u64) -> Result<Entry, (Option<Manifest>, String)> {
    let manifest = read_manifest(folder).map_err(|error| (None, error))?;
    let fingerprint = fingerprint(folder, Some(&manifest));
    let mut entry = Entry { manifest: manifest.clone(), folder: folder.to_path_buf(), fingerprint, effect: None, error: None, revision };
    if let Some(file) = &manifest.effect {
        match load_effect(folder, file) {
            Ok((compiled, params, outputs)) => {
                let values: Vec<f32> = params.iter().map(|param| param_value(param, saved.get(&manifest.id))).collect();
                let values = PluginValues::with_outputs(&values, compiled.output_count);
                entry.effect = Some(Effect { compiled, params, outputs, values });
            }
            Err(error) => entry.error = Some(error),
        }
    }
    for file in [&manifest.script, &manifest.style].into_iter().flatten() {
        if inside(folder, file).is_none() {
            entry.error = Some(format!("fichier « {file} » introuvable"));
        }
    }
    Ok(entry)
}

/// Relit les dossiers qui ont changé. Vrai si la liste a bougé.
fn scan() -> bool {
    let (dir, known): (Option<PathBuf>, BTreeMap<PathBuf, u128>) = {
        let registry = lock();
        (registry.dir.clone(), registry.entries.values().map(|entry| (entry.folder.clone(), entry.fingerprint)).collect())
    };
    let Some(dir) = dir else { return false };
    let Ok(listing) = std::fs::read_dir(&dir) else { return false };
    let folders: Vec<PathBuf> = listing.flatten().map(|item| item.path()).filter(|path| path.join(MANIFEST).is_file()).collect();
    let mut changed = known.keys().any(|folder| !folders.contains(folder));
    let mut rebuilt = Vec::new();
    for folder in &folders {
        let manifest = read_manifest(folder).ok();
        let print = fingerprint(folder, manifest.as_ref());
        if known.get(folder) != Some(&print) {
            rebuilt.push(folder.clone());
        }
    }
    if rebuilt.is_empty() && !changed {
        return false;
    }
    let mut registry = lock();
    registry.entries.retain(|_, entry| folders.contains(&entry.folder));
    for folder in rebuilt {
        registry.revision += 1;
        let revision = registry.revision;
        match build_entry(&folder, &registry.saved, revision) {
            Ok(entry) => {
                let id = entry.manifest.id.clone();
                match &entry.error {
                    Some(error) => eprintln!("[plugins] {id} : {error}"),
                    None => println!("[plugins] {id} chargé (révision {revision})"),
                }
                if let Some(other) = registry.entries.get(&id)
                    && other.folder != folder
                {
                    eprintln!("[plugins] {id} : deux dossiers portent cet identifiant, {} est ignoré", folder.display());
                    continue;
                }
                registry.entries.insert(id, entry);
            }
            Err((_, error)) => eprintln!("[plugins] {} : {error}", folder.display()),
        }
        changed = true;
    }
    changed
}

fn save_if_dirty() {
    let (bytes, path) = {
        let mut registry = lock();
        if !registry.dirty {
            return;
        }
        registry.dirty = false;
        (serde_json::to_vec_pretty(&registry.saved), paths::data_dir().map(|data| data.join(STATE_FILE)))
    };
    if let (Ok(bytes), Some(path)) = (bytes, path)
        && let Err(error) = paths::write_private(&path, &bytes)
    {
        eprintln!("[plugins] réglages non enregistrés : {error}");
    }
}

fn entry_json(entry: &Entry, saved: Option<&Saved>) -> Value {
    let id = &entry.manifest.id;
    let url = |file: &Option<String>| file.as_ref().map(|file| format!("/plugins/{id}/{}?r={}", file.trim_start_matches("./"), entry.revision));
    json!({
        "id": id,
        "name": entry.manifest.name,
        "version": entry.manifest.version,
        "author": entry.manifest.author,
        "description": entry.manifest.description,
        "homepage": entry.manifest.homepage,
        "enabled": saved.is_some_and(|saved| saved.enabled),
        "error": entry.error,
        "revision": entry.revision,
        "script": url(&entry.manifest.script),
        "style": url(&entry.manifest.style),
        "icon": url(&entry.manifest.icon),
        "image": url(&entry.manifest.image),
        "platforms": platforms(&json!(entry.manifest.platforms)),
        "folder": entry.folder.display().to_string(),
        "fromStore": entry.folder.join(crate::boutique::MARKER).is_file(),
        "position": saved.and_then(|saved| saved.position),
        "effect": entry.effect.as_ref().map(|effect| json!({
            "params": effect.params,
            "values": (0..effect.params.len()).map(|index| effect.values.get(index).unwrap_or(0.0)).collect::<Vec<_>>(),
            "outputs": effect.outputs,
        })),
    })
}

/// Liste pour l'interface.
pub fn list() -> Value {
    let registry = lock();
    Value::Array(registry.entries.values().map(|entry| entry_json(entry, registry.saved.get(&entry.manifest.id))).collect())
}

fn specs(registry: &Registry) -> Vec<PluginSpec> {
    let mut entries: Vec<&Entry> = registry.entries.values().collect();
    entries.sort_by_key(|entry| registry.saved.get(&entry.manifest.id).and_then(|saved| saved.position).unwrap_or(u32::MAX));
    entries
        .into_iter()
        .filter(|entry| registry.saved.get(&entry.manifest.id).is_some_and(|saved| saved.enabled))
        .filter_map(|entry| {
            let effect = entry.effect.as_ref()?;
            Some(PluginSpec { id: entry.manifest.id.clone(), effect: Arc::clone(&effect.compiled), values: Arc::clone(&effect.values) })
        })
        .collect()
}

fn publish() {
    let (list, specs) = {
        let registry = lock();
        let list = Value::Array(registry.entries.values().map(|entry| entry_json(entry, registry.saved.get(&entry.manifest.id))).collect());
        (list, specs(&registry))
    };
    if let Some(on_change) = ON_CHANGE.get() {
        on_change(list, specs);
    }
}

pub fn set_enabled(id: &str, on: bool) -> bool {
    {
        let mut registry = lock();
        if !registry.entries.contains_key(id) {
            return false;
        }
        registry.saved.entry(id.to_string()).or_default().enabled = on;
        registry.dirty = true;
        if on && let Some(effect) = registry.entries.get(id).and_then(|entry| entry.effect.as_ref()) {
            effect.values.request_reset();
        }
    }
    publish();
    true
}

/// Change un réglage pendant la lecture : le moteur le prend au bloc suivant, sans reconstruire la rangée.
/// Dernières valeurs publiées par l'effet, dans l'ordre de sa description.
pub fn outputs(id: &str) -> Value {
    let registry = lock();
    let Some(effect) = registry.entries.get(id).and_then(|entry| entry.effect.as_ref()) else { return Value::Null };
    json!(effect.values.outputs())
}

pub fn set_param(id: &str, index: usize, value: f32) -> bool {
    let mut registry = lock();
    let Some(effect) = registry.entries.get(id).and_then(|entry| entry.effect.as_ref()) else { return false };
    let Some(param) = effect.params.get(index) else { return false };
    let min = param.get("min").and_then(Value::as_f64).unwrap_or(0.0) as f32;
    let max = param.get("max").and_then(Value::as_f64).unwrap_or(1.0) as f32;
    let value = if value.is_finite() { bounded(value, min, max) } else { return false };
    effect.values.set(index, value);
    let key = param.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
    registry.saved.entry(id.to_string()).or_default().values.insert(key, value);
    registry.dirty = true;
    true
}

/// Range les effets dans l'ordre donné ; ceux qui n'y sont pas passent après.
pub fn set_order(order: &[String]) {
    {
        let mut registry = lock();
        let known: Vec<String> = registry.entries.keys().cloned().collect();
        for id in known {
            let position = order.iter().position(|item| *item == id).map(|index| index as u32);
            let saved = registry.saved.entry(id).or_default();
            if saved.position != position {
                saved.position = position;
                registry.dirty = true;
            }
        }
    }
    publish();
}

/// Remet les réglages d'un plugin à leurs valeurs par défaut.
/// Vide les mémoires de l'effet (analyse, échos) sans toucher à ses réglages.
pub fn clear(id: &str) -> bool {
    let registry = lock();
    let Some(effect) = registry.entries.get(id).and_then(|entry| entry.effect.as_ref()) else { return false };
    effect.values.request_reset();
    true
}

pub fn reset(id: &str) -> bool {
    let defaults: Vec<(usize, f32)> = {
        let mut registry = lock();
        let Some(effect) = registry.entries.get(id).and_then(|entry| entry.effect.as_ref()) else { return false };
        let defaults = effect.params.iter().enumerate().map(|(index, param)| (index, param_value(param, None))).collect();
        if let Some(saved) = registry.saved.get_mut(id) {
            saved.values.clear();
        }
        registry.dirty = true;
        defaults
    };
    {
        let registry = lock();
        if let Some(effect) = registry.entries.get(id).and_then(|entry| entry.effect.as_ref()) {
            for (index, value) in defaults {
                effect.values.set(index, value);
            }
        }
    }
    publish();
    true
}

/// Le moteur a retiré ce plugin (plantage, boucle sans fin) : il est coupé et l'erreur affichée.
pub fn mark_failed(id: &str, reason: &str) {
    {
        let mut registry = lock();
        if let Some(entry) = registry.entries.get_mut(id) {
            entry.error = Some(format!("arrêté par le moteur : {reason}"));
        }
        if let Some(saved) = registry.saved.get_mut(id) {
            saved.enabled = false;
            registry.dirty = true;
        }
    }
    publish();
}

/// Fichier servi à l'interface : `<id>/<chemin>`, seulement dans le dossier du plugin et pour les types connus.
pub fn resolve_file(rest: &str) -> Option<(Vec<u8>, &'static str)> {
    let (id, relative) = rest.split_once('/')?;
    if !valid_id(id) || relative.is_empty() {
        return None;
    }
    let folder = lock().entries.get(id)?.folder.clone();
    let path = inside(&folder, relative)?;
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    let content_type = SERVED.iter().find(|(known, _)| *known == extension)?.1;
    std::fs::read(path).ok().map(|body| (body, content_type))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_strict() {
        assert!(valid_id("bit-crusher_2"));
        assert!(!valid_id("../etc"));
        assert!(!valid_id("Majuscule"));
        assert!(!valid_id(""));
    }

    #[test]
    fn inverted_bounds_do_not_crash() {
        let param = json!({ "id": "g", "min": 5, "max": 1, "default": 2 });
        let saved = Saved { values: BTreeMap::from([("g".to_string(), 3.0)]), ..Saved::default() };
        assert_eq!(param_value(&param, Some(&saved)), 1.0);
    }

    #[test]
    fn files_stay_inside_their_folder() {
        let root = std::env::temp_dir().join(format!("spotirust-plugin-test-{}", std::process::id()));
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::write(root.join("a/ok.js"), "1").unwrap();
        std::fs::write(root.join("secret.txt"), "2").unwrap();
        assert!(inside(&root.join("a"), "ok.js").is_some());
        assert!(inside(&root.join("a"), "../secret.txt").is_none());
        let _ = std::fs::remove_dir_all(root);
    }
}
