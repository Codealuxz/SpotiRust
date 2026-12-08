//! Mémoire des réponses de Spotify sur le disque : un fichier par réponse, gardé sans limite de durée.
//!
//! Elle sert à deux choses : afficher tout de suite ce qui a déjà été vu (playlists, bibliothèque), et continuer
//! à l'afficher quand Spotify refuse les requêtes. Seul l'index (clé, validité, taille) reste en mémoire vive.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};

const FOLDER: &str = "api-cache";
const INDEX_FILE: &str = "index.json";
// Ancienne mémoire, tenue dans un seul fichier : remplacée par ce dossier.
const LEGACY_FILE: &str = "api-cache.json";
const BUDGET_BYTES: u64 = 96 * 1024 * 1024;
const ENTRY_LIMIT: usize = 4 * 1024 * 1024;
const INDEX_DELAY: Duration = Duration::from_secs(15);

#[derive(Serialize, Deserialize)]
struct Entry {
    file: u64,
    etag: Option<String>,
    /// Fin de validité, en millisecondes depuis 1970. Dépassée, la réponse reste servie faute de mieux.
    until: u64,
    bytes: u64,
    /// Rang du dernier usage : les réponses les moins récemment servies partent les premières.
    used: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct Index {
    next_file: u64,
    clock: u64,
    entries: HashMap<String, Entry>,
}

pub struct Shelved {
    pub etag: Option<String>,
    pub until: u64,
    pub body: Arc<str>,
}

static INDEX: OnceLock<Mutex<Index>> = OnceLock::new();
static DIRTY: AtomicBool = AtomicBool::new(false);
static SAVE_PLANNED: AtomicBool = AtomicBool::new(false);

// Un dossier par compte Spotify (cf. `profile`) : aucun tant que le compte n'est pas reconnu.
fn folder() -> Option<PathBuf> {
    Some(crate::profile::dir()?.join(FOLDER))
}

fn file_of(folder: &PathBuf, file: u64) -> PathBuf {
    folder.join(format!("{file:08x}.json"))
}

fn load() -> Index {
    let Some(folder) = folder() else { return Index::default() };
    if let Some(legacy) = folder.parent().map(|parent| parent.join(LEGACY_FILE)) {
        // Absent sur une installation récente : rien à retirer.
        let _ = fs::remove_file(legacy);
    }
    let stored = fs::read(folder.join(INDEX_FILE)).ok().and_then(|bytes| serde_json::from_slice::<Index>(&bytes).ok());
    stored.unwrap_or_else(|| {
        // Sans index lisible, les fichiers ne sont plus rattachés à rien : le dossier repart de zéro.
        let _ = fs::remove_dir_all(&folder);
        Index::default()
    })
}

fn index() -> MutexGuard<'static, Index> {
    INDEX.get_or_init(|| Mutex::new(load())).lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn save_index() {
    if !DIRTY.swap(false, Ordering::AcqRel) {
        return;
    }
    let Some(folder) = folder() else { return };
    let written = serde_json::to_vec(&*index())
        .map_err(|error| error.to_string())
        .and_then(|bytes| crate::paths::write_private(&folder.join(INDEX_FILE), &bytes).map_err(|error| error.to_string()));
    if let Err(error) = written {
        eprintln!("[api] index de la mémoire non enregistré : {error}");
    }
}

fn plan_save() {
    DIRTY.store(true, Ordering::Release);
    if SAVE_PLANNED.swap(true, Ordering::AcqRel) {
        return;
    }
    thread::spawn(|| {
        thread::sleep(INDEX_DELAY);
        SAVE_PLANNED.store(false, Ordering::Release);
        save_index();
    });
}

/// Au changement de compte : l'index du nouveau remplace celui en mémoire, déjà écrit sur le disque.
pub fn reload() {
    let fresh = load();
    *index() = fresh;
    DIRTY.store(false, Ordering::Release);
}

/// À la fermeture : l'index en attente part sur le disque.
pub fn flush() {
    save_index();
}

pub fn put(key: &str, etag: Option<String>, until: u64, body: &str) {
    let Some(folder) = folder() else { return };
    if body.len() > ENTRY_LIMIT {
        return;
    }
    let mut index = index();
    let file = match index.entries.get(key) {
        Some(known) => known.file,
        None => {
            index.next_file += 1;
            index.next_file
        }
    };
    if let Err(error) = crate::paths::write_private(&file_of(&folder, file), body.as_bytes()) {
        eprintln!("[api] réponse non gardée sur le disque : {error}");
        return;
    }
    index.clock += 1;
    let used = index.clock;
    index.entries.insert(key.to_string(), Entry { file, etag, until, bytes: body.len() as u64, used });
    let mut total: u64 = index.entries.values().map(|entry| entry.bytes).sum();
    while total > BUDGET_BYTES {
        let Some(oldest) = index.entries.iter().min_by_key(|(_, entry)| entry.used).map(|(key, _)| key.clone()) else { break };
        if let Some(removed) = index.entries.remove(&oldest) {
            total -= removed.bytes;
            // Un fichier déjà disparu libère la même place.
            let _ = fs::remove_file(file_of(&folder, removed.file));
        }
    }
    drop(index);
    plan_save();
}

pub fn get(key: &str) -> Option<Shelved> {
    let folder = folder()?;
    let mut index = index();
    index.clock += 1;
    let clock = index.clock;
    let entry = index.entries.get_mut(key)?;
    entry.used = clock;
    let (file, etag, until) = (entry.file, entry.etag.clone(), entry.until);
    drop(index);
    match fs::read_to_string(file_of(&folder, file)) {
        Ok(body) => Some(Shelved { etag, until, body: body.into() }),
        Err(_) => {
            // Fichier retiré à la main : l'entrée n'a plus de corps à servir.
            self::index().entries.remove(key);
            plan_save();
            None
        }
    }
}

pub fn set_until(key: &str, until: u64) {
    if let Some(entry) = index().entries.get_mut(key) {
        entry.until = until;
        plan_save();
    }
}

/// Marque comme à relire les réponses dont la clé est retenue par `touched` ; leur copie reste servie en attendant.
pub fn expire(touched: impl Fn(&str) -> bool) {
    let mut changed = false;
    for (key, entry) in index().entries.iter_mut() {
        // L'étiquette part aussi : Spotify répond parfois 304 sur une liste qui vient de changer, la copie périmée reviendrait.
        if (entry.until > 0 || entry.etag.is_some()) && touched(key) {
            entry.until = 0;
            entry.etag = None;
            changed = true;
        }
    }
    if changed {
        plan_save();
    }
}

pub fn clear() {
    *index() = Index::default();
    DIRTY.store(false, Ordering::Release);
    if let Some(folder) = folder() {
        // Dossier absent : il n'y avait rien à vider.
        let _ = fs::remove_dir_all(folder);
    }
}
