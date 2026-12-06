//! Styles d'un artiste : Spotify ne les fournit plus. Deezer (sans clé, 50 requêtes par 5 s) les donne.
//! MusicBrainz est abandonné : une requête par seconde, et il refuse souvent ; ListenBrainz exige son identifiant.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use oauth2::reqwest;
use oauth2::url::Url;
use serde::Deserialize;
use serde_json::{Value, json};

// Après un refus du service, plus aucune demande ne part pendant ce délai : insister prolonge le blocage.
const COOLDOWN: Duration = Duration::from_secs(90);
const NAME_LIMIT: usize = 120;

const DEEZER_SEARCH_URL: &str = "https://api.deezer.com/search/artist";
pub(crate) const DEEZER_ARTIST_URL: &str = "https://api.deezer.com/artist/";
const DEEZER_SEARCH_LIMIT: &str = "5";
const DEEZER_ALBUMS_LIMIT: &str = "15";
/// Deezer tolère 50 requêtes par tranche de 5 secondes : 120 ms d'écart restent en dessous.
const DEEZER_GAP: Duration = Duration::from_millis(120);
/// Sans délai maximal, une connexion bloquée retiendrait le verrou et figerait toutes les lectures Deezer.
const DEEZER_TIMEOUT: Duration = Duration::from_secs(10);
const DEEZER_GENRES_KEPT: usize = 2;

static DEEZER_LAST_CALL: Mutex<Option<Instant>> = Mutex::new(None);
static DEEZER_RESTING_UNTIL: Mutex<Option<Instant>> = Mutex::new(None);
const KEPT_FILE: &str = "genres.json";
// Styles déjà lus, par nom d'artiste, gardés sur le disque : ils ne dépendent ni du compte ni de la session, et ne sont jamais redemandés.
static KEPT: OnceLock<Mutex<HashMap<String, Vec<String>>>> = OnceLock::new();

fn kept_path() -> Option<PathBuf> {
    Some(crate::paths::data_dir()?.join(KEPT_FILE))
}

fn kept() -> MutexGuard<'static, HashMap<String, Vec<String>>> {
    KEPT.get_or_init(|| {
        let stored = kept_path().and_then(|path| fs::read(path).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok());
        Mutex::new(stored.unwrap_or_default())
    })
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn keep(name: String, genres: &[String]) {
    let mut kept = kept();
    kept.insert(name, genres.to_vec());
    let Some(path) = kept_path() else { return };
    let written = serde_json::to_vec(&*kept)
        .map_err(|error| error.to_string())
        .and_then(|bytes| crate::paths::write_private(&path, &bytes).map_err(|error| error.to_string()));
    if let Err(error) = written {
        eprintln!("[styles] non enregistrés : {error}");
    }
}

#[derive(Deserialize)]
pub struct GenresRequest {
    pub id: u64,
    name: String,
}

/// Les 26 genres de Deezer, traduits dans les mots que l'interface range en familles. Les autres n'en forment pas.
fn deezer_genre(id: i64) -> &'static [&'static str] {
    match id {
        132 => &["pop"],
        116 => &["rap", "hip hop"],
        152 => &["rock"],
        113 => &["dance"],
        165 => &["r&b"],
        85 => &["alternative rock"],
        106 => &["electronic"],
        466 => &["folk"],
        144 => &["reggae"],
        129 => &["jazz"],
        84 => &["country"],
        52 => &["chanson"],
        98 => &["classical"],
        173 => &["soundtrack"],
        464 => &["metal"],
        169 => &["soul", "funk"],
        2 => &["afro"],
        153 => &["blues"],
        197 => &["latin"],
        _ => &[],
    }
}

#[derive(Deserialize)]
struct DeezerPage<T> {
    #[serde(default = "Vec::new")]
    data: Vec<T>,
    error: Option<Value>,
}

#[derive(Deserialize)]
struct DeezerArtist {
    id: i64,
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
struct DeezerAlbum {
    #[serde(default)]
    genre_id: i64,
}

pub(crate) fn deezer_fetch<T: for<'de> Deserialize<'de>>(http: &reqwest::blocking::Client, url: Url) -> Result<Vec<T>, String> {
    let mut last = DEEZER_LAST_CALL.lock().map_err(|e| e.to_string())?;
    if DEEZER_RESTING_UNTIL.lock().map_err(|e| e.to_string())?.is_some_and(|until| Instant::now() < until) {
        return Err("Deezer au repos".to_string());
    }
    if let Some(wait) = last.and_then(|at| DEEZER_GAP.checked_sub(at.elapsed())) {
        thread::sleep(wait);
    }
    let response = http.get(url).timeout(DEEZER_TIMEOUT).send();
    *last = Some(Instant::now());
    let response = response.map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("Deezer statut {}", response.status().as_u16()));
    }
    let text = response.text().map_err(|e| e.to_string())?;
    let page: DeezerPage<T> = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    // Deezer signale un quota dépassé dans un corps 200, pas par le statut.
    if let Some(error) = page.error {
        *DEEZER_RESTING_UNTIL.lock().map_err(|e| e.to_string())? = Some(Instant::now() + COOLDOWN);
        return Err(format!("Deezer refuse : {}", error["message"].as_str().unwrap_or("erreur")));
    }
    Ok(page.data)
}

/// Lettres et chiffres en minuscules : « AC/DC » et « ACDC » désignent le même artiste.
pub(crate) fn plain(name: &str) -> String {
    name.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

static DEEZER_IDS: OnceLock<Mutex<HashMap<String, Option<i64>>>> = OnceLock::new();

/// Identifiant Deezer d'un artiste au nom exact, gardé en mémoire pour la session.
pub(crate) fn deezer_artist(http: &reqwest::blocking::Client, name: &str) -> Result<Option<i64>, String> {
    let wanted = plain(name);
    let ids = DEEZER_IDS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(known) = ids.lock().map_err(|e| e.to_string())?.get(&wanted) {
        return Ok(*known);
    }
    let search = Url::parse_with_params(DEEZER_SEARCH_URL, &[("q", name), ("limit", DEEZER_SEARCH_LIMIT)]).map_err(|e| e.to_string())?;
    let found = deezer_fetch::<DeezerArtist>(http, search)?.into_iter().find(|artist| plain(&artist.name) == wanted).map(|artist| artist.id);
    ids.lock().map_err(|e| e.to_string())?.insert(wanted, found);
    Ok(found)
}

/// Le genre le plus fréquent parmi ses albums : un artiste n'en porte pas dans sa fiche Deezer.
fn find_deezer(http: &reqwest::blocking::Client, name: &str) -> Result<Vec<String>, String> {
    let Some(id) = deezer_artist(http, name)? else {
        return Ok(Vec::new());
    };
    let albums = Url::parse_with_params(&format!("{DEEZER_ARTIST_URL}{id}/albums"), &[("limit", DEEZER_ALBUMS_LIMIT)]).map_err(|e| e.to_string())?;
    let mut counts: HashMap<i64, usize> = HashMap::new();
    for album in deezer_fetch::<DeezerAlbum>(http, albums)? {
        if !deezer_genre(album.genre_id).is_empty() {
            *counts.entry(album.genre_id).or_default() += 1;
        }
    }
    let mut ranked: Vec<(i64, usize)> = counts.into_iter().collect();
    ranked.sort_by(|first, second| second.1.cmp(&first.1).then(first.0.cmp(&second.0)));
    Ok(ranked.into_iter().take(DEEZER_GENRES_KEPT).flat_map(|(id, _)| deezer_genre(id).iter().map(|genre| (*genre).to_string())).collect())
}

pub(crate) fn clean_name(raw: &str) -> String {
    raw.trim().chars().filter(|c| !c.is_control() && *c != '"' && *c != '\\').take(NAME_LIMIT).collect()
}

fn find(http: &reqwest::blocking::Client, request: &GenresRequest) -> Result<Vec<String>, String> {
    let name = clean_name(&request.name);
    if name.is_empty() {
        return Err("demande invalide".to_string());
    }
    find_deezer(http, &name)
}

pub fn lookup(http: &reqwest::blocking::Client, request: &GenresRequest) -> Value {
    let key = request.name.trim().to_lowercase();
    let known = kept().get(&key).cloned();
    if let Some(genres) = known.as_ref().filter(|genres| !genres.is_empty()) {
        return json!({ "status": "ok", "genres": genres });
    }
    // Un artiste resté sans style a encore sa chance, une seule fois par session côté interface.
    if known.is_some() {
        let genres = find(http, request).unwrap_or_default();
        if !genres.is_empty() {
            keep(key, &genres);
        }
        return json!({ "status": "ok", "genres": genres });
    }
    match find(http, request) {
        Ok(genres) => {
            keep(key, &genres);
            json!({ "status": "ok", "genres": genres })
        }
        Err(error) => {
            eprintln!("[styles] {error}");
            json!({ "status": "error" })
        }
    }
}
