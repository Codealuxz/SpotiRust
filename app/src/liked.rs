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
use serde_json::value::RawValue;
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
// Listes de pays et liens externes, lourds et jamais lus par l'interface.
const UNUSED_FIELDS: [&str; 4] = ["available_markets", "external_ids", "external_urls", "preview_url"];
const TRACK_URI_PREFIX: &str = "spotify:track:";
const STATUS_RATE_LIMITED: u16 = 429;

const LIKED_PATH: &str = "/v1/me/tracks";

/// Un like gardé en texte JSON : un arbre `Value` pèserait plusieurs fois plus lourd en mémoire,
/// pour une bibliothèque qu'on ne fait que renvoyer telle quelle à l'interface.
#[derive(Serialize, Deserialize)]
#[serde(transparent)]
struct Track(Box<RawValue>);

#[derive(Deserialize)]
struct TrackKeys {
    id: Option<String>,
    #[serde(default)]
    artists: Vec<ArtistKey>,
}

#[derive(Deserialize)]
struct ArtistKey {
    id: Option<String>,
}

impl Track {
    fn from_value(value: &Value) -> Option<Self> {
        serde_json::value::to_raw_value(value).ok().map(Self)
    }

    fn keys(&self) -> Option<TrackKeys> {
        serde_json::from_str(self.0.get()).ok()
    }

    fn id(&self) -> Option<String> {
        self.keys()?.id
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Index {
    /// Nombre de likes annoncé par Spotify au dernier contrôle.
    total: u64,
    /// Nombre de likes parcourus, les plus récents d'abord.
    covered: u64,
    tracks: Vec<Track>,
}

impl Index {
    fn head_matches(&self, head: &[Option<Value>]) -> bool {
        let known = self.tracks.iter().map(Track::id);
        head.iter().flatten().map(|track| track["id"].as_str().map(str::to_string)).zip(known).all(|(fresh, known)| fresh == known)
            && head.iter().flatten().count() <= self.tracks.len()
    }
}

fn to_tracks<'a>(values: impl IntoIterator<Item = &'a Value>) -> Vec<Track> {
    values.into_iter().filter_map(Track::from_value).collect()
}

static INDEX: OnceLock<Mutex<Index>> = OnceLock::new();
// Deux pages artiste ouvertes coup sur coup ne lancent pas deux parcours.
static REFRESH: Mutex<()> = Mutex::new(());

fn index_path() -> Option<PathBuf> {
    Some(crate::profile::dir()?.join(INDEX_FILE))
}

fn stored_index() -> Index {
    index_path().and_then(|path| fs::read(path).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn index() -> MutexGuard<'static, Index> {
    INDEX
        .get_or_init(|| Mutex::new(stored_index()))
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

/// Au changement de compte : l'index du nouveau, tel qu'il a été laissé.
pub fn reload() {
    let fresh = stored_index();
    *index() = fresh;
}

/// Mémoire effacée à la demande : l'index du compte en cours repart de zéro.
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
    let request = ApiRequest { id: 0, method: "GET".to_string(), path: LIKED_PATH.to_string(), query, body: None, cached_only: false };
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
                    // Gardée pour que la liste complète, servie depuis l'index, sache encore trier par date d'ajout.
                    track["added_at"] = entry["added_at"].take();
                    let lighten = |holder: &mut Value| {
                        if let Some(fields) = holder.as_object_mut() {
                            for field in UNUSED_FIELDS {
                                fields.remove(field);
                            }
                        }
                    };
                    lighten(&mut track);
                    lighten(&mut track["album"]);
                    if let Some(artists) = track["artists"].as_array_mut() {
                        artists.iter_mut().for_each(lighten);
                    }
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
    let mut tracks = to_tracks(first.entries.iter().flatten());
    while covered < total.min(SCAN_MAX) {
        thread::sleep(SCAN_PAUSE);
        let next = page(auth, http, covered)?;
        if next.entries.is_empty() {
            break;
        }
        covered += next.entries.len() as u64;
        tracks.extend(to_tracks(next.entries.iter().flatten()));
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
            let fresh = to_tracks(first.entries[..added].iter().flatten());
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

/// Ne relit que la première page : les likes faits ailleurs (téléphone) qui manquent en tête de l'index y sont ajoutés.
/// Un seul appel, même pour une grosse bibliothèque ; un retrait fait ailleurs attend le prochain parcours complet.
pub fn refresh_recent(auth: &Auth, http: &reqwest::blocking::Client) -> Value {
    api::expire_path(LIKED_PATH);
    if index().covered == 0 {
        return match refresh(auth, http) {
            Ok(()) => json!({ "added": 0, "total": index().total }),
            Err(status) => json!({ "error": format!("Erreur {status}"), "status": status }),
        };
    }
    let first = match page(auth, http, 0) {
        Ok(first) => first,
        Err(status) => return json!({ "error": format!("Erreur {status}"), "status": status }),
    };
    let mut index = index();
    let known: std::collections::HashSet<String> = index.tracks.iter().filter_map(Track::id).collect();
    let fresh = to_tracks(first.entries.iter().flatten().filter(|track| track["id"].as_str().is_some_and(|id| !known.contains(id))));
    let added = fresh.len();
    if added > 0 {
        index.tracks.splice(0..0, fresh);
        index.covered += added as u64;
    }
    index.total = first.total;
    save(&index);
    json!({ "added": added, "total": index.total })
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
    index.tracks.retain(|track| !track.id().is_some_and(|id| ids.contains(&id.as_str())));
    let removed = (before - index.tracks.len()) as u64;
    if removed > 0 {
        index.total = index.total.saturating_sub(removed);
        index.covered = index.covered.saturating_sub(removed);
        save(&index);
    }
}

/// Toute la bibliothèque, lue dans l'index : aucun appel à Spotify une fois l'index construit.
pub fn all(auth: &Auth, http: &reqwest::blocking::Client) -> String {
    if index().covered == 0 && api::blocked_seconds().is_none() {
        if let Err(status) = refresh(auth, http) {
            return json!({ "error": format!("Erreur {status}"), "status": status }).to_string();
        }
    }
    let index = index();
    reply_with(&index, index.tracks.iter().collect())
}

/// Réponse montée directement en texte : la bibliothèque n'est jamais redéployée en arbre `Value`.
fn reply_with(index: &Index, tracks: Vec<&Track>) -> String {
    #[derive(Serialize)]
    struct Reply<'a> {
        tracks: Vec<&'a Track>,
        scanned: u64,
        total: u64,
    }
    serde_json::to_string(&Reply { tracks, scanned: index.covered, total: index.total }).unwrap_or_else(|_| "null".to_string())
}

/// Titres likés d'un artiste. Le tri se fait ici : la vue web ne reçoit que les titres retenus.
pub fn by_artist(auth: &Auth, http: &reqwest::blocking::Client, artist_id: &str) -> String {
    if artist_id.is_empty() || artist_id.len() > ARTIST_ID_MAX || !artist_id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return json!({ "error": "artiste non reconnu" }).to_string();
    }
    // Pendant un blocage de Spotify, l'index déjà construit répond seul.
    let refreshed = if api::blocked_seconds().is_some() { Err(STATUS_RATE_LIMITED) } else { refresh(auth, http) };
    let index = index();
    if let Err(status) = refreshed
        && index.covered == 0
    {
        return json!({ "error": format!("Erreur {status}"), "status": status }).to_string();
    }
    let tracks: Vec<&Track> = index
        .tracks
        .iter()
        .filter(|track| track.keys().is_some_and(|keys| keys.artists.iter().any(|artist| artist.id.as_deref() == Some(artist_id))))
        .collect();
    reply_with(&index, tracks)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(id: &str) -> Value {
        json!({ "id": id, "artists": [{ "id": "a" }] })
    }

    #[test]
    fn la_tete_de_l_index_est_comparee_aux_likes_recents() {
        let index = Index { total: 3, covered: 3, tracks: to_tracks(&[track("1"), track("2"), track("3")]) };
        assert!(index.head_matches(&[Some(track("1")), None, Some(track("2"))]));
        assert!(!index.head_matches(&[Some(track("2"))]));
        assert!(!index.head_matches(&[Some(track("1")), Some(track("2")), Some(track("3")), Some(track("4"))]));
    }
}
