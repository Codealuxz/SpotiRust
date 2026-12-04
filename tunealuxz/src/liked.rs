//! Titres likés d'un artiste, servis depuis un index local de la bibliothèque.
//!
//! Parcourir les likes à chaque page artiste coûtait jusqu'à quarante appels : c'est ce qui épuisait le quota.
//! L'index est construit une fois, puis tenu à jour avec la seule première page (les likes récents sont en tête).

use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::Duration;

use oauth2::reqwest;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::api::{self, ApiRequest};
use crate::auth::Auth;

const PAGE_SIZE: u64 = 50;
// Au-delà, le parcours coûterait trop d'appels : seuls les likes les plus récents sont examinés.
const SCAN_MAX: u64 = 2000;
const ARTIST_ID_MAX: usize = 64;
const INDEX_FILE: &str = "liked-index.json";
// Le premier parcours passe après le reste de l'app : il laisse de la place dans le budget de requêtes.
const SCAN_PAUSE: Duration = Duration::from_millis(700);
// Listes de pays, très lourdes et jamais affichées.
const HEAVY_FIELD: &str = "available_markets";
const TRACK_URI_PREFIX: &str = "spotify:track:";
const STATUS_RATE_LIMITED: u16 = 429;

#[derive(Default, Serialize, Deserialize)]
struct Index {
    /// Nombre de likes annoncé par Spotify au dernier contrôle.
    total: u64,
    /// Nombre de likes parcourus, les plus récents d'abord.
    covered: u64,
    tracks: Vec<Value>,
}

impl Index {
    fn head_matches(&self, head: &[Option<Value>]) -> bool {
        let known = self.tracks.iter().map(|track| &track["id"]);
        head.iter().flatten().map(|track| &track["id"]).zip(known).all(|(fresh, known)| fresh == known)
            && head.iter().flatten().count() <= self.tracks.len()
    }
}

static INDEX: OnceLock<Mutex<Index>> = OnceLock::new();
// Deux pages artiste ouvertes coup sur coup ne lancent pas deux parcours.
static REFRESH: Mutex<()> = Mutex::new(());

fn index_path() -> Option<PathBuf> {
    Some(crate::paths::data_dir()?.join(INDEX_FILE))
}

fn index() -> MutexGuard<'static, Index> {
    INDEX
        .get_or_init(|| {
            let stored = index_path().and_then(|path| fs::read(path).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok());
            Mutex::new(stored.unwrap_or_default())
        })
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn save(index: &Index) {
    let Some(path) = index_path() else { return };
    let written = serde_json::to_vec(index)
        .map_err(|error| error.to_string())
        .and_then(|bytes| crate::paths::write_private(&path, &bytes).map_err(|error| error.to_string()));
    if let Err(error) = written {
        eprintln!("[likes] index non enregistré : {error}");
    }
}

/// Au changement de compte, l'index de l'ancien ne doit pas resservir.
pub fn forget() {
    *index() = Index::default();
    if let Some(path) = index_path() {
        // Un fichier déjà absent n'est pas une erreur : il n'y avait simplement pas d'index.
        let _ = fs::remove_file(path);
    }
}

struct Page {
    total: u64,
    /// Un like par entrée ; `None` pour ceux sans identifiant (fichiers locaux), qui comptent quand même.
    entries: Vec<Option<Value>>,
}

fn page(auth: &Auth, http: &reqwest::blocking::Client, offset: u64) -> Result<Page, u16> {
    let mut query = Map::new();
    query.insert("limit".to_string(), json!(PAGE_SIZE));
    query.insert("offset".to_string(), json!(offset));
    let request = ApiRequest { id: 0, method: "GET".to_string(), path: "/v1/me/tracks".to_string(), query, body: None, cached_only: false };
    let response = api::call(auth, http, &request);
    if response.status != 200 {
        return Err(response.status);
    }
    let mut body = serde_json::from_str::<Value>(&response.body).map_err(|_| 0u16)?;
    let total = body["total"].as_u64().unwrap_or(0);
    let entries = body["items"]
        .as_array_mut()
        .map(|items| {
            items
                .iter_mut()
                .map(|entry| {
                    let mut track = entry["track"].take();
                    if !track["id"].is_string() {
                        return None;
                    }
                    let lighten = |holder: &mut Value| holder.as_object_mut().and_then(|fields| fields.remove(HEAVY_FIELD));
                    lighten(&mut track);
                    lighten(&mut track["album"]);
                    Some(track)
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(Page { total, entries })
}

fn full_scan(auth: &Auth, http: &reqwest::blocking::Client, first: Page) -> Result<Index, u16> {
    let total = first.total;
    let mut covered = first.entries.len() as u64;
    let mut tracks: Vec<Value> = first.entries.into_iter().flatten().collect();
    while covered < total.min(SCAN_MAX) {
        thread::sleep(SCAN_PAUSE);
        let next = page(auth, http, covered)?;
        if next.entries.is_empty() {
            break;
        }
        covered += next.entries.len() as u64;
        tracks.extend(next.entries.into_iter().flatten());
    }
    println!("[likes] index construit : {covered} likes parcourus sur {total}");
    Ok(Index { total, covered, tracks })
}

/// Met l'index à jour avec le moins d'appels possible : aucun si rien n'a bougé, un seul pour quelques nouveaux likes.
fn refresh(auth: &Auth, http: &reqwest::blocking::Client) -> Result<(), u16> {
    let _turn = REFRESH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let first = page(auth, http, 0)?;
    {
        let mut index = index();
        let added = first.total.saturating_sub(index.total) as usize;
        let built = index.covered > 0 || (first.total == 0 && index.total == 0);
        if built && added == 0 && first.total == index.total && index.head_matches(&first.entries) {
            return Ok(());
        }
        // Quelques likes de plus, tous sur la première page, suivis des titres déjà connus : on les ajoute en tête.
        if built && added > 0 && added <= first.entries.len() && index.head_matches(&first.entries[added..]) {
            let fresh: Vec<Value> = first.entries[..added].iter().flatten().cloned().collect();
            index.tracks.splice(0..0, fresh);
            index.total = first.total;
            index.covered = (index.covered + added as u64).min(first.total);
            save(&index);
            return Ok(());
        }
    }
    let rebuilt = full_scan(auth, http, first)?;
    save(&rebuilt);
    *index() = rebuilt;
    Ok(())
}

/// Un like retiré depuis l'app sort aussitôt de l'index, sans reparcourir la bibliothèque.
pub fn note_removed(request: &ApiRequest) {
    if !(request.path.starts_with("/v1/me/library") || request.path.starts_with("/v1/me/tracks")) {
        return;
    }
    let mut names: Vec<String> = Vec::new();
    let sources = ["uris", "ids"].into_iter().flat_map(|key| [request.query.get(key), request.body.as_ref().and_then(|body| body.get(key))]);
    for source in sources.flatten() {
        match source {
            Value::String(list) => names.extend(list.split(',').map(str::to_string)),
            Value::Array(list) => names.extend(list.iter().filter_map(Value::as_str).map(str::to_string)),
            _ => {}
        }
    }
    let ids: Vec<&str> = names.iter().map(|name| name.strip_prefix(TRACK_URI_PREFIX).unwrap_or(name)).collect();
    if ids.is_empty() {
        return;
    }
    let mut index = index();
    let before = index.tracks.len();
    index.tracks.retain(|track| !track["id"].as_str().is_some_and(|id| ids.contains(&id)));
    let removed = (before - index.tracks.len()) as u64;
    if removed > 0 {
        index.total = index.total.saturating_sub(removed);
        index.covered = index.covered.saturating_sub(removed);
        save(&index);
    }
}

/// Titres likés d'un artiste. Le tri se fait ici : la vue web ne reçoit que les titres retenus.
pub fn by_artist(auth: &Auth, http: &reqwest::blocking::Client, artist_id: &str) -> Value {
    if artist_id.is_empty() || artist_id.len() > ARTIST_ID_MAX || !artist_id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return json!({ "error": "artiste non reconnu" });
    }
    // Pendant un blocage de Spotify, l'index déjà construit répond seul.
    let refreshed = if api::blocked_seconds().is_some() { Err(STATUS_RATE_LIMITED) } else { refresh(auth, http) };
    let index = index();
    if let Err(status) = refreshed
        && index.covered == 0
    {
        return json!({ "error": format!("Erreur {status}"), "status": status });
    }
    let tracks: Vec<&Value> = index
        .tracks
        .iter()
        .filter(|track| track["artists"].as_array().is_some_and(|artists| artists.iter().any(|artist| artist["id"] == artist_id)))
        .collect();
    json!({ "tracks": tracks, "scanned": index.covered, "total": index.total })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(id: &str) -> Value {
        json!({ "id": id, "artists": [{ "id": "a" }] })
    }

    #[test]
    fn la_tete_de_l_index_est_comparee_aux_likes_recents() {
        let index = Index { total: 3, covered: 3, tracks: vec![track("1"), track("2"), track("3")] };
        assert!(index.head_matches(&[Some(track("1")), None, Some(track("2"))]));
        assert!(!index.head_matches(&[Some(track("2"))]));
        assert!(!index.head_matches(&[Some(track("1")), Some(track("2")), Some(track("3")), Some(track("4"))]));
    }
}
