//! Playlists maison de SpotiRust, préparées avec Deezer (gratuit, sans compte) : sorties récentes des artistes
//! écoutés, et découvertes parmi les artistes proches. Spotify ne sert ensuite qu'à retrouver les titres.

use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use oauth2::reqwest;
use oauth2::url::Url;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::genres::{DEEZER_ARTIST_URL, clean_name, deezer_artist, deezer_fetch, plain};

const ARTISTS_MAX: usize = 80;
/// Deezer ne trie pas les sorties par date : 100 couvrent tout ce qu'un artiste a publié récemment.
const RELEASES_READ: &str = "100";
const DAYS_MAX: u32 = 60;
const SEEDS_MAX: usize = 16;
const RELATED_READ: &str = "15";
const DISCOVER_ARTISTS: usize = 20;
const TOP_READ: &str = "2";
const DAY_SECONDS: u64 = 86_400;

#[derive(Deserialize)]
struct Release {
    #[serde(default)]
    title: String,
    #[serde(default)]
    release_date: String,
    #[serde(default)]
    record_type: String,
}

#[derive(Deserialize)]
struct Related {
    id: i64,
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
struct Top {
    #[serde(default)]
    title: String,
    artist: Option<Named>,
}

#[derive(Deserialize)]
struct Named {
    #[serde(default)]
    name: String,
}

/// Date civile (AAAA-MM-JJ) d'un nombre de jours depuis 1970, selon l'algorithme de Howard Hinnant.
fn civil_date(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

fn cutoff(days: u32) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_secs()).unwrap_or_default();
    civil_date(((now - u64::from(days.min(DAYS_MAX)) * DAY_SECONDS) / DAY_SECONDS) as i64)
}

fn names(raw: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    raw.iter().map(|name| clean_name(name)).filter(|name| !name.is_empty() && seen.insert(plain(name))).take(ARTISTS_MAX).collect()
}

/// Sorties parues depuis `days` jours chez ces artistes, de la plus récente à la plus ancienne.
pub fn releases(http: &reqwest::blocking::Client, artists: &[String], days: u32) -> Value {
    let since = cutoff(days);
    let mut found = Vec::new();
    for name in names(artists) {
        let id = match deezer_artist(http, &name) {
            Ok(Some(id)) => id,
            Ok(None) => continue,
            Err(error) => {
                eprintln!("[mixes] {error}");
                break;
            }
        };
        let Ok(url) = Url::parse_with_params(&format!("{DEEZER_ARTIST_URL}{id}/albums"), &[("limit", RELEASES_READ)]) else { continue };
        match deezer_fetch::<Release>(http, url) {
            Ok(list) => found.extend(list.into_iter().filter(|release| release.release_date >= since).map(|release| {
                json!({ "artist": name, "title": release.title, "date": release.release_date, "kind": release.record_type })
            })),
            Err(error) => {
                eprintln!("[mixes] {error}");
                break;
            }
        }
    }
    found.sort_by(|first, second| second["date"].as_str().cmp(&first["date"].as_str()));
    json!({ "releases": found })
}

/// Titres phares d'artistes proches de ceux écoutés, sans ceux déjà connus. Un artiste cité par plusieurs passe devant.
pub fn discover(http: &reqwest::blocking::Client, seeds: &[String], known: &[String]) -> Value {
    let known: HashSet<String> = known.iter().chain(seeds).map(|name| plain(name)).collect();
    let mut score: HashMap<i64, (String, usize)> = HashMap::new();
    for name in names(seeds).into_iter().take(SEEDS_MAX) {
        let Ok(Some(id)) = deezer_artist(http, &name) else { continue };
        let Ok(url) = Url::parse_with_params(&format!("{DEEZER_ARTIST_URL}{id}/related"), &[("limit", RELATED_READ)]) else { continue };
        let Ok(related) = deezer_fetch::<Related>(http, url) else { break };
        for artist in related.into_iter().filter(|artist| !known.contains(&plain(&artist.name))) {
            score.entry(artist.id).or_insert_with(|| (artist.name.clone(), 0)).1 += 1;
        }
    }
    let mut ranked: Vec<(i64, (String, usize))> = score.into_iter().collect();
    ranked.sort_by(|first, second| second.1.1.cmp(&first.1.1).then(first.1.0.cmp(&second.1.0)));
    let mut tracks = Vec::new();
    for (id, (artist, _)) in ranked.into_iter().take(DISCOVER_ARTISTS) {
        let Ok(url) = Url::parse_with_params(&format!("{DEEZER_ARTIST_URL}{id}/top"), &[("limit", TOP_READ)]) else { continue };
        let Ok(top) = deezer_fetch::<Top>(http, url) else { break };
        tracks.extend(top.into_iter().map(|track| json!({ "title": track.title, "artist": track.artist.map(|named| named.name).unwrap_or_else(|| artist.clone()) })));
    }
    println!("[mixes] découvertes : {} titres proposés par Deezer", tracks.len());
    json!({ "tracks": tracks })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_like_the_calendar() {
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(civil_date(20_791), "2026-12-04");
        assert_eq!(civil_date(11_016), "2000-02-29");
    }
}
