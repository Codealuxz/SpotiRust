//! ListenBrainz : envoi des écoutes et lecture de l'historique, gratuit et sans clé d'application.
//! Chaque utilisateur colle le jeton de son propre profil ; il reste dans le trousseau.

use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use oauth2::reqwest;
use oauth2::reqwest::header::{AUTHORIZATION, CONTENT_TYPE, USER_AGENT};
use serde::Deserialize;
use serde_json::{Value, json};

const API_URL: &str = "https://api.listenbrainz.org/1";
const SETTINGS_URL: &str = "https://listenbrainz.org/settings/";
/// L'adresse e-mail du compte se vérifie côté MusicBrainz, par lequel on se connecte à ListenBrainz.
const EMAIL_URL: &str = "https://musicbrainz.org/account/edit";
/// ListenBrainz bloque les requêtes sans nom d'app ni moyen de contact.
const AGENT: &str = concat!("SpotiRust/", env!("CARGO_PKG_VERSION"), " ( https://github.com/Codealuxz/SpotiRust )");
const TOKEN_ACCOUNT: &str = "listenbrainz-token";
const USER_ACCOUNT: &str = "listenbrainz-user";
/// Une requête par seconde au plus, d'après la documentation.
const CALL_GAP: Duration = Duration::from_secs(1);
const TIMEOUT: Duration = Duration::from_secs(20);
const RESET_MAX: u64 = 60;
const LISTENS_PER_PAGE: u32 = 1000;
const IMPORT_MAX: usize = 1000;
const PENDING_LIMIT: usize = 500;
const TEXT_LIMIT: usize = 300;
const TOKEN_LIMIT: usize = 64;
/// La documentation refuse les dates antérieures.
const OLDEST_LISTEN: u64 = 1_033_430_400;

#[derive(Clone, Default)]
struct Account {
    token: Option<String>,
    user: Option<String>,
}

static ACCOUNT: Mutex<Option<Account>> = Mutex::new(None);
static NEXT_CALL: Mutex<Option<Instant>> = Mutex::new(None);
/// Écoutes refusées faute de réseau : renvoyées avec la suivante.
static PENDING: Mutex<Vec<Scrobble>> = Mutex::new(Vec::new());
/// Dernier refus à montrer dans les réglages (adresse e-mail non vérifiée, par exemple).
static PROBLEM: Mutex<Option<String>> = Mutex::new(None);

fn set_problem(problem: Option<String>) {
    *PROBLEM.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = problem;
}

#[derive(Deserialize, Clone)]
pub struct Scrobble {
    artist: String,
    track: String,
    #[serde(default)]
    album: String,
    #[serde(default)]
    duration: u64,
    #[serde(default)]
    timestamp: u64,
    #[serde(default)]
    uri: String,
}

fn account() -> Account {
    let mut cached = ACCOUNT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    cached
        .get_or_insert_with(|| Account { token: crate::secrets::load(TOKEN_ACCOUNT), user: crate::secrets::load(USER_ACCOUNT) })
        .clone()
}

fn remember(next: Account) {
    *ACCOUNT.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(next);
}

fn clip(text: &str) -> String {
    text.chars().take(TEXT_LIMIT).collect()
}

fn valid_token(token: &str) -> bool {
    !token.is_empty() && token.len() <= TOKEN_LIMIT && token.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// Attend son tour, envoie, puis cale le prochain appel sur les en-têtes de limite ; un 429 est retenté une fois.
fn call(build: impl Fn() -> reqwest::blocking::RequestBuilder) -> Result<Value, (u16, String)> {
    for attempt in 0..2 {
        {
            let mut next = NEXT_CALL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(wait) = next.and_then(|at| at.checked_duration_since(Instant::now())) {
                thread::sleep(wait);
            }
            *next = Some(Instant::now() + CALL_GAP);
        }
        let response = build().header(USER_AGENT, AGENT).timeout(TIMEOUT).send().map_err(|error| (0, error.to_string()))?;
        let status = response.status().as_u16();
        let header = |name: &str| response.headers().get(name).and_then(|value| value.to_str().ok()).and_then(|value| value.parse::<u64>().ok());
        let reset = header("x-ratelimit-reset-in").unwrap_or(1).min(RESET_MAX);
        if header("x-ratelimit-remaining") == Some(0) || status == 429 {
            *NEXT_CALL.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Instant::now() + Duration::from_secs(reset));
        }
        if status == 429 && attempt == 0 {
            continue;
        }
        let text = response.text().map_err(|error| (0, error.to_string()))?;
        let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if status >= 400 {
            let message = body.get("error").and_then(Value::as_str).unwrap_or("erreur").to_string();
            return Err((status, message));
        }
        return Ok(body);
    }
    Err((429, "trop de requêtes".into()))
}

pub fn state() -> Value {
    let problem = PROBLEM.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    json!({ "user": account().user, "problem": problem })
}

pub fn link(http: &reqwest::blocking::Client, token: &str) -> Value {
    let token = token.trim();
    if !valid_token(token) {
        return json!({ "error": "Le jeton est une suite de lettres, de chiffres et de tirets." });
    }
    let body = match call(|| http.get(format!("{API_URL}/validate-token")).header(AUTHORIZATION, format!("Token {token}"))) {
        Ok(body) => body,
        Err((_, message)) => return json!({ "error": format!("ListenBrainz ne répond pas : {message}") }),
    };
    let user = body.get("user_name").and_then(Value::as_str).filter(|_| body["valid"].as_bool() == Some(true));
    let Some(user) = user else { return json!({ "error": "Jeton refusé par ListenBrainz." }) };
    crate::secrets::save(TOKEN_ACCOUNT, token);
    crate::secrets::save(USER_ACCOUNT, user);
    remember(Account { token: Some(token.into()), user: Some(user.into()) });
    set_problem(probe_submit(http, token));
    println!("[listenbrainz] compte relié");
    state()
}

/// ListenBrainz contrôle l'adresse e-mail avant de lire les écoutes : une liste vide suffit à savoir si elles seront refusées,
/// sans rien envoyer. Un compte en règle répond 400 (liste vide), un e-mail non vérifié 401.
fn probe_submit(http: &reqwest::blocking::Client, token: &str) -> Option<String> {
    let body = json!({ "listen_type": "single", "payload": [] }).to_string();
    let result = call(|| {
        http.post(format!("{API_URL}/submit-listens"))
            .header(AUTHORIZATION, format!("Token {token}"))
            .header(CONTENT_TYPE, "application/json")
            .body(body.clone())
    });
    match result {
        Err((401, message)) => Some(clip(&message)),
        _ => None,
    }
}

pub fn logout() {
    crate::secrets::forget(TOKEN_ACCOUNT);
    crate::secrets::forget(USER_ACCOUNT);
    remember(Account::default());
}

/// Adresses fixes : l'interface ne choisit pas ce qui s'ouvre dans le navigateur.
fn open(address: &str) {
    if let Err(error) = crate::paths::open_in_browser(address) {
        eprintln!("[listenbrainz] navigateur introuvable : {error}");
    }
}

pub fn open_settings_page() {
    open(SETTINGS_URL);
}

pub fn open_email_page() {
    open(EMAIL_URL);
}

fn spotify_link(uri: &str) -> Option<String> {
    let id = uri.strip_prefix("spotify:track:")?;
    (id.len() == 22 && id.bytes().all(|byte| byte.is_ascii_alphanumeric())).then(|| format!("https://open.spotify.com/track/{id}"))
}

fn listen(scrobble: &Scrobble, with_time: bool) -> Value {
    let mut info = json!({ "submission_client": "SpotiRust", "submission_client_version": env!("CARGO_PKG_VERSION"), "music_service": "spotify.com" });
    if scrobble.duration > 0 {
        info["duration_ms"] = json!(scrobble.duration * 1000);
    }
    if let Some(link) = spotify_link(&scrobble.uri) {
        info["spotify_id"] = json!(link);
    }
    let mut metadata = json!({ "artist_name": clip(&scrobble.artist), "track_name": clip(&scrobble.track), "additional_info": info });
    if !scrobble.album.is_empty() {
        metadata["release_name"] = json!(clip(&scrobble.album));
    }
    let mut entry = json!({ "track_metadata": metadata });
    if with_time {
        entry["listened_at"] = json!(scrobble.timestamp);
    }
    entry
}

fn submit(http: &reqwest::blocking::Client, kind: &str, payload: Vec<Value>) -> Result<(), (u16, String)> {
    let Some(token) = account().token else { return Ok(()) };
    let token_valid = |token: &str| {
        call(|| http.get(format!("{API_URL}/validate-token")).header(AUTHORIZATION, format!("Token {token}"))).map(|body| body["valid"].as_bool() == Some(true))
    };
    let body = json!({ "listen_type": kind, "payload": payload }).to_string();
    let result = call(|| {
        http.post(format!("{API_URL}/submit-listens"))
            .header(AUTHORIZATION, format!("Token {token}"))
            .header(CONTENT_TYPE, "application/json")
            .body(body.clone())
    })
    .map(|_| ());
    match &result {
        // Un 401 peut venir d'autre chose que le jeton (adresse e-mail non vérifiée) : le compte n'est délié que si le jeton ne vaut plus rien.
        Err((401, message)) => {
            if token_valid(&token) == Ok(false) {
                eprintln!("[listenbrainz] jeton refusé, compte délié");
                logout();
            } else {
                set_problem(Some(clip(message)));
            }
        }
        Ok(()) => set_problem(None),
        Err(_) => {}
    }
    result
}

pub fn now_playing(http: &reqwest::blocking::Client, track: &Scrobble) {
    if let Err((code, message)) = submit(http, "playing_now", vec![listen(track, false)]) {
        eprintln!("[listenbrainz] lecture en cours non transmise ({code}) : {message}");
    }
}

pub fn scrobble(http: &reqwest::blocking::Client, track: Scrobble) {
    if track.timestamp < OLDEST_LISTEN || track.artist.is_empty() || track.track.is_empty() {
        return;
    }
    let batch: Vec<Scrobble> = {
        let mut pending = PENDING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        pending.push(track);
        let count = pending.len().min(IMPORT_MAX);
        pending.drain(..count).collect()
    };
    let kind = if batch.len() == 1 { "single" } else { "import" };
    match submit(http, kind, batch.iter().map(|scrobble| listen(scrobble, true)).collect()) {
        Ok(()) => println!("[listenbrainz] {} écoute(s) envoyée(s)", batch.len()),
        Err((code, message)) => {
            eprintln!("[listenbrainz] écoute non transmise ({code}) : {message}");
            // Seules les pannes de réseau et les limites valent un nouvel essai ; un refus se répéterait.
            if code == 0 || code == 429 || code >= 500 {
                let mut pending = PENDING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                pending.splice(0..0, batch);
                pending.truncate(PENDING_LIMIT);
            }
        }
    }
}

#[derive(Deserialize)]
pub struct Loved {
    artist: String,
    track: String,
}

const LOVED_MAX: usize = 100;

/// ListenBrainz ne reconnaît un titre que par son identifiant MusicBrainz : il est d'abord cherché par nom.
fn recording_id(http: &reqwest::blocking::Client, token: &str, loved: &Loved) -> Result<Option<String>, (u16, String)> {
    let query = [("artist_name", clip(&loved.artist)), ("recording_name", clip(&loved.track))];
    let body = call(|| http.get(format!("{API_URL}/metadata/lookup/")).query(&query).header(AUTHORIZATION, format!("Token {token}")))?;
    Ok(body["recording_mbid"].as_str().filter(|id| id.len() == 36 && id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')).map(String::from))
}

/// « Aimé » (ou plus rien) sur ListenBrainz, pour nourrir ses recommandations. Renvoie combien de titres ont été reconnus et envoyés.
pub fn love(http: &reqwest::blocking::Client, tracks: Vec<Loved>, loved: bool) -> Value {
    feedback(http, tracks, i32::from(loved))
}

/// Avis sur des titres : 1 aimé, −1 à écarter des recommandations, 0 sans avis.
pub fn feedback(http: &reqwest::blocking::Client, tracks: Vec<Loved>, score: i32) -> Value {
    let score = score.clamp(-1, 1);
    let Some(token) = account().token else { return json!({ "error": "not_linked" }) };
    let (mut sent, mut unknown) = (0, 0);
    for track in tracks.iter().take(LOVED_MAX).filter(|track| !track.artist.is_empty() && !track.track.is_empty()) {
        let id = match recording_id(http, &token, track) {
            Ok(Some(id)) => id,
            Ok(None) => {
                unknown += 1;
                continue;
            }
            Err((code, message)) => return json!({ "error": format!("{code} {message}"), "sent": sent }),
        };
        let body = json!({ "recording_mbid": id, "score": score }).to_string();
        let result = call(|| {
            http.post(format!("{API_URL}/feedback/recording-feedback"))
                .header(AUTHORIZATION, format!("Token {token}"))
                .header(CONTENT_TYPE, "application/json")
                .body(body.clone())
        });
        if let Err((code, message)) = result {
            if code == 401 {
                set_problem(Some(clip(&message)));
            }
            return json!({ "error": format!("{code} {message}"), "sent": sent });
        }
        sent += 1;
    }
    let verb = match score {
        1 => "aimé(s)",
        -1 => "écarté(s)",
        _ => "sans avis",
    };
    println!("[listenbrainz] {sent} titre(s) {verb}, {unknown} inconnu(s)");
    json!({ "sent": sent, "unknown": unknown })
}

const PLAYLIST_URL: &str = "https://listenbrainz.org/playlist/";
const RECOMMENDATIONS_READ: &str = "6";

fn playlist_id(identifier: &str) -> Option<&str> {
    let id = identifier.strip_prefix(PLAYLIST_URL)?.trim_end_matches('/');
    (id.len() == 36 && id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')).then_some(id)
}

/// Playlists que ListenBrainz calcule chaque semaine pour l'utilisateur (vide tant qu'il n'a pas assez d'écoutes).
pub fn recommendations(http: &reqwest::blocking::Client) -> Value {
    let Some(user) = account().user else { return json!({ "error": "not_linked" }) };
    if !user.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte)) {
        return json!({ "error": "nom de compte inattendu" });
    }
    let body = match call(|| http.get(format!("{API_URL}/user/{user}/playlists/createdfor")).query(&[("count", RECOMMENDATIONS_READ)])) {
        Ok(body) => body,
        Err((code, message)) => return json!({ "error": format!("{code} {message}") }),
    };
    let playlists: Vec<Value> = body["playlists"]
        .as_array()
        .map(|playlists| {
            playlists
                .iter()
                .filter_map(|entry| {
                    let playlist = &entry["playlist"];
                    let id = playlist_id(playlist["identifier"].as_str()?)?;
                    Some(json!({ "id": id, "title": clip(playlist["title"].as_str().unwrap_or_default()), "date": clip(playlist["date"].as_str().unwrap_or_default()) }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "playlists": playlists })
}

/// Seul un identifiant de playlist ListenBrainz s'ouvre : l'adresse complète est reconstruite ici.
pub fn open_playlist(id: &str) {
    let address = format!("{PLAYLIST_URL}{id}");
    if playlist_id(&address).is_some() {
        open(&address);
    }
}

/// Une page d'historique, des plus récentes aux plus anciennes, avant `before` (0 : maintenant).
pub fn recent(http: &reqwest::blocking::Client, before: u64) -> Value {
    let Some(user) = account().user else { return json!({ "error": "not_linked" }) };
    if !user.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte)) {
        return json!({ "error": "nom de compte inattendu" });
    }
    let mut query = vec![("count", LISTENS_PER_PAGE.to_string())];
    if before > 0 {
        query.push(("max_ts", before.to_string()));
    }
    let body = match call(|| http.get(format!("{API_URL}/user/{user}/listens")).query(&query)) {
        Ok(body) => body,
        Err((code, message)) => return json!({ "error": format!("{code} {message}") }),
    };
    let tracks: Vec<Value> = body["payload"]["listens"]
        .as_array()
        .map(|listens| {
            listens
                .iter()
                .filter_map(|listen| {
                    let metadata = &listen["track_metadata"];
                    Some(json!({
                        "artist": clip(metadata["artist_name"].as_str()?),
                        "name": clip(metadata["track_name"].as_str()?),
                        "album": clip(metadata["release_name"].as_str().unwrap_or_default()),
                        "at": listen["listened_at"].as_u64()?,
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "tracks": tracks })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_only_real_track_ids() {
        assert_eq!(spotify_link("spotify:track:0123456789abcdefABCDEF").as_deref(), Some("https://open.spotify.com/track/0123456789abcdefABCDEF"));
        assert_eq!(spotify_link("spotify:episode:0123456789abcdefABCDEF"), None);
        assert_eq!(spotify_link("spotify:track:../x"), None);
    }

    #[test]
    fn accepts_listenbrainz_tokens() {
        assert!(valid_token("0e0fa1a7-9d16-4c6b-8a0b-1f0a6d3d2c11"));
        assert!(!valid_token("abc def"));
        assert!(!valid_token(""));
    }
}
