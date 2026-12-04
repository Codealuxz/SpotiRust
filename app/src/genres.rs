//! Styles d'un artiste, demandés à MusicBrainz : Spotify ne les fournit plus.

use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use oauth2::reqwest;
use oauth2::url::Url;
use serde::Deserialize;
use serde_json::{Value, json};

const SEARCH_URL: &str = "https://musicbrainz.org/ws/2/artist/";
const USER_AGENT: &str = concat!("SpotiRust/", env!("CARGO_PKG_VERSION"));
const NAME_LIMIT: usize = 120;
const GENRES_KEPT: usize = 5;
/// En dessous, la recherche a renvoyé un autre artiste au nom voisin.
const MIN_SCORE: u32 = 90;
/// MusicBrainz tolère une requête par seconde et par adresse.
const MIN_GAP: Duration = Duration::from_millis(1100);

static LAST_CALL: Mutex<Option<Instant>> = Mutex::new(None);

#[derive(Deserialize)]
pub struct GenresRequest {
    pub id: u64,
    name: String,
}

#[derive(Deserialize)]
struct Search {
    #[serde(default)]
    artists: Vec<Found>,
}

#[derive(Deserialize)]
struct Found {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    score: u32,
}

#[derive(Deserialize)]
struct Artist {
    #[serde(default)]
    genres: Vec<Genre>,
}

#[derive(Deserialize)]
struct Genre {
    name: String,
    #[serde(default)]
    count: i64,
}

fn fetch<T: for<'de> Deserialize<'de>>(http: &reqwest::blocking::Client, url: Url) -> Result<T, String> {
    // Le verrou reste tenu pendant l'attente : les demandes partent une à une, espacées.
    let mut last = LAST_CALL.lock().map_err(|e| e.to_string())?;
    if let Some(wait) = last.and_then(|at| MIN_GAP.checked_sub(at.elapsed())) {
        thread::sleep(wait);
    }
    let response = http.get(url).header("User-Agent", USER_AGENT).send();
    *last = Some(Instant::now());
    let response = response.map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("statut {}", response.status().as_u16()));
    }
    let text = response.text().map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn find(http: &reqwest::blocking::Client, request: &GenresRequest) -> Result<Vec<String>, String> {
    let name: String = request.name.trim().chars().filter(|c| !c.is_control() && *c != '"' && *c != '\\').take(NAME_LIMIT).collect();
    if name.is_empty() {
        return Err("demande invalide".to_string());
    }
    let query = format!("artist:\"{name}\"");
    let search = Url::parse_with_params(SEARCH_URL, &[("query", query.as_str()), ("fmt", "json"), ("limit", "1")]).map_err(|e| e.to_string())?;
    let found = fetch::<Search>(http, search)?.artists.into_iter().next();
    let Some(found) = found.filter(|artist| artist.score >= MIN_SCORE && artist.name.to_lowercase() == name.to_lowercase()) else {
        return Ok(Vec::new());
    };
    if !found.id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return Err("identifiant inattendu".to_string());
    }
    let lookup = Url::parse_with_params(&format!("{SEARCH_URL}{}", found.id), &[("inc", "genres"), ("fmt", "json")]).map_err(|e| e.to_string())?;
    let mut genres = fetch::<Artist>(http, lookup)?.genres;
    genres.retain(|genre| genre.count > 0);
    genres.sort_by(|first, second| second.count.cmp(&first.count));
    Ok(genres.into_iter().take(GENRES_KEPT).map(|genre| genre.name).collect())
}

pub fn lookup(http: &reqwest::blocking::Client, request: &GenresRequest) -> Value {
    match find(http, request) {
        Ok(genres) => json!({ "status": "ok", "genres": genres }),
        Err(error) => {
            eprintln!("[styles] {error}");
            json!({ "status": "error" })
        }
    }
}
