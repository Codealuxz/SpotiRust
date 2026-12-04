//! Paroles d'un titre, demandées au service ouvert LRCLIB quand l'onglet « Paroles » est affiché.

use oauth2::reqwest;
use oauth2::url::Url;
use serde::Deserialize;
use serde_json::{Value, json};

const GET_URL: &str = "https://lrclib.net/api/get";
const SEARCH_URL: &str = "https://lrclib.net/api/search";
const USER_AGENT: &str = concat!("SpotiRust/", env!("CARGO_PKG_VERSION"));
const TEXT_LIMIT: usize = 300;
const LYRICS_LIMIT: usize = 100_000;
const DURATION_RANGE: std::ops::RangeInclusive<f64> = 1.0..=7200.0;
/// Écart de durée toléré pour retenir une autre version du même titre.
const DURATION_TOLERANCE: f64 = 3.0;
const STATUS_NOT_FOUND: u16 = 404;

#[derive(Deserialize)]
pub struct LyricsRequest {
    pub id: u64,
    track: String,
    artist: String,
    #[serde(default)]
    album: String,
    duration: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    #[serde(default)]
    track_name: String,
    #[serde(default)]
    duration: f64,
    #[serde(default)]
    instrumental: bool,
    plain_lyrics: Option<String>,
    synced_lyrics: Option<String>,
}

impl Entry {
    fn has_text(&self) -> bool {
        self.synced_lyrics.is_some() || self.plain_lyrics.is_some() || self.instrumental
    }

    fn reply(self) -> Value {
        let keep = |text: Option<String>| text.filter(|text| !text.trim().is_empty() && text.len() <= LYRICS_LIMIT);
        json!({
            "status": "ok",
            "instrumental": self.instrumental,
            "synced": keep(self.synced_lyrics),
            "plain": keep(self.plain_lyrics),
        })
    }
}

fn clean(text: &str) -> String {
    text.trim().chars().filter(|c| !c.is_control()).take(TEXT_LIMIT).collect()
}

fn fetch<T: for<'de> Deserialize<'de>>(http: &reqwest::blocking::Client, base: &str, query: &[(&str, &str)]) -> Result<Option<T>, String> {
    let url = Url::parse_with_params(base, query).map_err(|e| e.to_string())?;
    let response = http.get(url).header("User-Agent", USER_AGENT).send().map_err(|e| e.to_string())?;
    let status = response.status();
    if status.as_u16() == STATUS_NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(format!("statut {}", status.as_u16()));
    }
    let text = response.text().map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map(Some).map_err(|e| e.to_string())
}

fn find(http: &reqwest::blocking::Client, request: &LyricsRequest) -> Result<Option<Entry>, String> {
    let (track, artist, album) = (clean(&request.track), clean(&request.artist), clean(&request.album));
    if track.is_empty() || artist.is_empty() || !DURATION_RANGE.contains(&request.duration) {
        return Err("demande invalide".to_string());
    }
    let seconds = request.duration.round().to_string();
    let exact = [("track_name", track.as_str()), ("artist_name", artist.as_str()), ("album_name", album.as_str()), ("duration", seconds.as_str())];
    if let Some(entry) = fetch::<Entry>(http, GET_URL, &exact)?.filter(Entry::has_text) {
        return Ok(Some(entry));
    }
    // L'album diffère souvent d'une édition à l'autre : on retient la version de même durée.
    let loose = [("track_name", track.as_str()), ("artist_name", artist.as_str())];
    let candidates = fetch::<Vec<Entry>>(http, SEARCH_URL, &loose)?.unwrap_or_default();
    // La recherche est approximative : sans le même titre, ce seraient les paroles d'une autre chanson.
    let wanted = track.to_lowercase();
    let close = |entry: &Entry| {
        entry.has_text() && entry.track_name.trim().to_lowercase() == wanted && (entry.duration - request.duration).abs() <= DURATION_TOLERANCE
    };
    let mut matching: Vec<Entry> = candidates.into_iter().filter(close).collect();
    let best = matching.iter().position(|entry| entry.synced_lyrics.is_some()).unwrap_or(0);
    Ok((!matching.is_empty()).then(|| matching.swap_remove(best)))
}

pub fn lookup(http: &reqwest::blocking::Client, request: &LyricsRequest) -> Value {
    match find(http, request) {
        Ok(Some(entry)) => entry.reply(),
        Ok(None) => json!({ "status": "none" }),
        Err(error) => {
            eprintln!("[paroles] {error}");
            json!({ "status": "error" })
        }
    }
}
