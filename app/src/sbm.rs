//! Crossfade (l'ancien SB'Music, d'où les noms en « sbm ») : catalogue de secours quand l'API Spotify ne répond plus. Connexion facultative, depuis les réglages.

use std::collections::VecDeque;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use oauth2::reqwest;
use oauth2::url::{Url, form_urlencoded};
use oauth2::{CsrfToken, PkceCodeChallenge};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tiny_http::{Header, Request, Response};

use crate::{paths, secrets};

const AUTHORIZE_URL: &str = "https://cf-music.fr/oauth/authorize";
const TOKEN_URL: &str = "https://cf-music.fr/oauth/token";
const API_URL: &str = "https://cf-music.fr/api/v1";
/// App Crossfade publique fournie avec le build, sans secret : l'utilisateur n'a que son compte à connecter.
const BUNDLED_CLIENT_ID: Option<&str> = option_env!("CROSSFADE_CLIENT_ID");
pub const CALLBACK_PATH: &str = "/sbm-callback";
pub const REDIRECT_URI: &str = "http://127.0.0.1:8888/sbm-callback";
pub const STREAM_PREFIX: &str = "/sbm/stream/";
const SCOPES: &str = "streaming user-read-profile";
const SECRET_ACCOUNT: &str = "sbm-client-secret";
const REFRESH_ACCOUNT: &str = "sbm-refresh-token";
const SETTINGS_FILE: &str = "sbm.json";
const STREAM_FOLDER: &str = "sbm-streams";
const STREAM_CACHE_FILES: usize = 150;
/// Limite annoncée par Crossfade.
const RATE_REQUESTS: usize = 36;
const RATE_WINDOW: Duration = Duration::from_secs(30);
const TIMEOUT: Duration = Duration::from_secs(20);
const STREAM_TIMEOUT: Duration = Duration::from_secs(120);
/// Réponse OAuth d'un jeton de rafraîchissement expiré ou révoqué : il ne marchera plus jamais.
const DEAD_TOKEN: &str = "invalid_grant";
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);
const DEFAULT_LIFETIME: Duration = Duration::from_secs(3600);
const CLIENT_ID_LENGTH: usize = 32;
const SECRET_LIMIT: usize = 200;
const QUERY_LIMIT: usize = 200;
const SEARCH_MAX: u32 = 20;
const ID_LIMIT: usize = 64;
const STREAM_KEY_BYTES: usize = 24;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Settings {
    client_id: Option<String>,
    #[serde(default = "enabled")]
    backup: bool,
}

const fn enabled() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Self { client_id: None, backup: true }
    }
}

struct Pending {
    verifier: String,
    state: String,
}

#[derive(Default)]
struct Session {
    loaded: bool,
    access: Option<(String, Instant)>,
    refresh: Option<String>,
    pending: Option<Pending>,
}

static SETTINGS: Mutex<Option<Settings>> = Mutex::new(None);
static SESSION: Mutex<Session> = Mutex::new(Session { loaded: false, access: None, refresh: None, pending: None });
static SENT: Mutex<VecDeque<Instant>> = Mutex::new(VecDeque::new());
/// Un seul téléchargement de flux à la fois : deux demandes du même titre ne le récupèrent pas deux fois.
static DOWNLOAD: Mutex<()> = Mutex::new(());

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn http() -> &'static reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::blocking::ClientBuilder::new()
            .timeout(TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("client HTTP Crossfade")
    })
}

fn stream_http() -> &'static reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::blocking::ClientBuilder::new()
            .timeout(STREAM_TIMEOUT)
            .redirect(reqwest::redirect::Policy::limited(5))
            .build()
            .expect("client HTTP des flux Crossfade")
    })
}

/// Clé tirée à chaque lancement : une page web ouverte ailleurs ne peut pas faire télécharger de flux à l'app.
fn stream_key() -> &'static str {
    static KEY: OnceLock<String> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut key = String::new();
        while key.len() < STREAM_KEY_BYTES {
            key.push_str(CsrfToken::new_random().secret());
        }
        key.retain(|c| c.is_ascii_alphanumeric());
        key
    })
}

fn settings_path() -> Option<PathBuf> {
    paths::data_dir().map(|dir| dir.join(SETTINGS_FILE))
}

fn settings() -> Settings {
    let mut stored = lock(&SETTINGS);
    stored
        .get_or_insert_with(|| {
            settings_path()
                .and_then(|path| fs::read(path).ok())
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default()
        })
        .clone()
}

fn bundled_client_id() -> Option<&'static str> {
    BUNDLED_CLIENT_ID.filter(|id| valid_client_id(id))
}

fn valid_client_id(id: &str) -> bool {
    id.len() == CLIENT_ID_LENGTH && id.chars().all(|c| c.is_ascii_hexdigit())
}

/// L'app personnelle si elle est renseignée, sinon celle du build.
fn client_id() -> Option<String> {
    settings().client_id.or_else(|| bundled_client_id().map(String::from))
}

fn save_settings(next: Settings) -> Result<(), String> {
    let path = settings_path().ok_or("dossier des réglages introuvable")?;
    let bytes = serde_json::to_vec(&next).map_err(|e| e.to_string())?;
    paths::write_private(&path, &bytes).map_err(|e| format!("réglages Crossfade non enregistrés : {e}"))?;
    *lock(&SETTINGS) = Some(next);
    Ok(())
}

fn session() -> MutexGuard<'static, Session> {
    let mut session = lock(&SESSION);
    if !session.loaded {
        session.refresh = secrets::load(REFRESH_ACCOUNT);
        session.loaded = true;
    }
    session
}

pub fn state() -> Value {
    let settings = settings();
    json!({
        "clientId": settings.client_id,
        "bundledApp": bundled_client_id().is_some(),
        "hasSecret": secrets::load(SECRET_ACCOUNT).is_some(),
        "connected": session().refresh.is_some(),
        "backup": settings.backup,
        "redirectUri": REDIRECT_URI,
        "streamKey": stream_key(),
    })
}

/// Relie une app personnelle ; un Client ID vide revient à l'app du build.
pub fn set_app(client_id: &str, secret: Option<&str>) -> Result<Value, String> {
    let client_id = client_id.trim().to_ascii_lowercase();
    let bundled = client_id.is_empty() && bundled_client_id().is_some();
    if !bundled && !valid_client_id(&client_id) {
        return Err("Client ID invalide : 32 caractères hexadécimaux".to_string());
    }
    let secret = secret.map(str::trim).filter(|secret| !secret.is_empty());
    if let Some(secret) = secret
        && (secret.len() > SECRET_LIMIT || secret.chars().any(char::is_whitespace))
    {
        return Err("Client secret invalide".to_string());
    }
    let mut next = settings();
    let client_id = (!bundled).then_some(client_id);
    // Une session et un secret n'ont de valeur que pour l'app qui les a donnés.
    if next.client_id != client_id {
        logout();
        secrets::forget(SECRET_ACCOUNT);
    }
    next.client_id = client_id;
    save_settings(next)?;
    if let Some(secret) = secret.filter(|_| !bundled) {
        secrets::save(SECRET_ACCOUNT, secret);
    }
    Ok(state())
}

pub fn set_backup(enabled: bool) -> Result<Value, String> {
    let mut next = settings();
    next.backup = enabled;
    save_settings(next)?;
    Ok(state())
}

pub fn begin_login() -> Result<(), String> {
    let client_id = client_id().ok_or("ajoute d’abord le Client ID Crossfade")?;
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let csrf = CsrfToken::new_random();
    let mut url = Url::parse(AUTHORIZE_URL).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &client_id)
        .append_pair("redirect_uri", REDIRECT_URI)
        .append_pair("scope", SCOPES)
        .append_pair("state", csrf.secret())
        .append_pair("code_challenge", challenge.as_str())
        .append_pair("code_challenge_method", "S256");
    session().pending = Some(Pending { verifier: verifier.secret().clone(), state: csrf.secret().clone() });
    let opened = paths::open_in_browser(url.as_str()).map_err(|e| format!("ouverture du navigateur impossible : {e}"))?;
    if opened.success() { Ok(()) } else { Err("la commande d'ouverture du navigateur a échoué".to_string()) }
}

#[derive(Deserialize)]
struct Token {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
}

fn post_token(fields: &[(&str, &str)]) -> Result<Token, String> {
    let client_id = client_id().ok_or("Client ID Crossfade absent")?;
    let secret = settings().client_id.and_then(|_| secrets::load(SECRET_ACCOUNT));
    let mut form = form_urlencoded::Serializer::new(String::new());
    for (key, value) in fields {
        form.append_pair(key, value);
    }
    form.append_pair("client_id", &client_id);
    if let Some(secret) = &secret {
        form.append_pair("client_secret", secret);
    }
    let response = http()
        .post(TOKEN_URL)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form.finish())
        .send()
        .map_err(|e| format!("Crossfade injoignable : {e}"))?;
    let status = response.status();
    let body = response.text().map_err(|e| e.to_string())?;
    if !status.is_success() {
        let reason = serde_json::from_str::<Value>(&body).ok().and_then(|v| v["error"].as_str().map(String::from)).unwrap_or_default();
        return Err(format!("jeton Crossfade refusé ({} {reason})", status.as_u16()));
    }
    serde_json::from_str(&body).map_err(|e| format!("réponse Crossfade illisible : {e}"))
}

fn keep(session: &mut Session, token: Token) {
    if let Some(refresh) = token.refresh_token {
        secrets::save(REFRESH_ACCOUNT, &refresh);
        session.refresh = Some(refresh);
    }
    let lifetime = token.expires_in.map_or(DEFAULT_LIFETIME, Duration::from_secs);
    session.access = Some((token.access_token, Instant::now() + lifetime));
}

pub fn finish_login(code: &str, state: &str) -> Result<(), String> {
    let pending = session().pending.take().ok_or("aucune connexion Crossfade en attente")?;
    if state != pending.state {
        return Err("paramètre state inattendu".to_string());
    }
    let token = post_token(&[
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", REDIRECT_URI),
        ("code_verifier", &pending.verifier),
    ])?;
    if token.refresh_token.is_none() {
        return Err("Crossfade n'a pas renvoyé de jeton de rafraîchissement".to_string());
    }
    keep(&mut session(), token);
    Ok(())
}

pub fn logout() {
    let mut session = session();
    session.access = None;
    session.refresh = None;
    session.pending = None;
    secrets::forget(REFRESH_ACCOUNT);
}

// Le verrou reste tenu pendant le rafraîchissement : un jeton tourné deux fois en invaliderait un.
fn access_token(force: bool) -> Result<String, String> {
    let mut session = session();
    if !force
        && let Some((token, expiry)) = &session.access
        && Instant::now() + EXPIRY_MARGIN < *expiry
    {
        return Ok(token.clone());
    }
    let refresh = session.refresh.clone().ok_or("Crossfade n'est pas connecté")?;
    let token = post_token(&[("grant_type", "refresh_token"), ("refresh_token", &refresh)]).inspect_err(|error| {
        if error.contains(DEAD_TOKEN) {
            session.access = None;
            session.refresh = None;
            secrets::forget(REFRESH_ACCOUNT);
        }
    })?;
    keep(&mut session, token);
    session.access.as_ref().map(|(token, _)| token.clone()).ok_or_else(|| "jeton absent".to_string())
}

fn throttle() {
    loop {
        let wait = {
            let mut sent = lock(&SENT);
            let now = Instant::now();
            while sent.front().is_some_and(|first| now.duration_since(*first) > RATE_WINDOW) {
                sent.pop_front();
            }
            if sent.len() < RATE_REQUESTS {
                sent.push_back(now);
                return;
            }
            RATE_WINDOW.saturating_sub(now.duration_since(sent[0])) + Duration::from_millis(50)
        };
        thread::sleep(wait);
    }
}

fn get(path: &str) -> Result<Value, String> {
    let mut force = false;
    loop {
        let token = access_token(force)?;
        throttle();
        let response = http()
            .get(format!("{API_URL}{path}"))
            .bearer_auth(token)
            .send()
            .map_err(|e| format!("Crossfade injoignable : {e}"))?;
        let status = response.status().as_u16();
        if status == 401 && !force {
            force = true;
            continue;
        }
        if status != 200 {
            return Err(format!("Crossfade a refusé la requête ({status})"));
        }
        let text = response.text().map_err(|e| e.to_string())?;
        return serde_json::from_str(&text).map_err(|e| format!("réponse Crossfade illisible : {e}"));
    }
}

pub fn search(query: &str, limit: u32) -> Value {
    let query: String = query.trim().chars().take(QUERY_LIMIT).collect();
    if query.is_empty() {
        return json!({ "tracks": [] });
    }
    let path = format!(
        "/search?{}",
        form_urlencoded::Serializer::new(String::new())
            .append_pair("q", &query)
            .append_pair("limit", &limit.clamp(1, SEARCH_MAX).to_string())
            .finish()
    );
    match get(&path) {
        Ok(data) => json!({ "tracks": data.get("tracks").cloned().unwrap_or_else(|| json!([])) }),
        Err(error) => json!({ "error": error }),
    }
}

/// Session à coller dans l'app iPhone : même format que celui qu'elle lit à la connexion.
pub fn export() -> Value {
    let access = match access_token(false) {
        Ok(access) => access,
        Err(error) => return json!({ "error": error }),
    };
    let session = session();
    let (Some(refresh), Some((_, expiry))) = (session.refresh.clone(), session.access.as_ref()) else {
        return json!({ "error": "Crossfade n'est pas connecté" });
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let expires_at = (now + expiry.saturating_duration_since(Instant::now())).as_millis() as u64;
    let mut sbm = json!({ "accessToken": access, "refreshToken": refresh, "expiresAt": expires_at });
    let own_app = settings().client_id.is_some();
    if let Some(client_id) = client_id() {
        sbm["clientId"] = json!(client_id);
    }
    let mut payload = json!({ "sbm": sbm });
    if own_app && let Some(secret) = secrets::load(SECRET_ACCOUNT) {
        payload["sbmSecret"] = json!(secret);
    }
    payload
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= ID_LIMIT && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn stream_folder() -> Option<PathBuf> {
    paths::data_dir().map(|dir| dir.join(STREAM_FOLDER))
}

fn prune(folder: &std::path::Path) {
    let Ok(entries) = fs::read_dir(folder) else { return };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| Some((entry.metadata().ok()?.modified().ok()?, entry.path())))
        .collect();
    if files.len() <= STREAM_CACHE_FILES {
        return;
    }
    files.sort();
    for (_, path) in files.iter().take(files.len() - STREAM_CACHE_FILES) {
        let _ = fs::remove_file(path);
    }
}

fn download(id: &str, path: &std::path::Path) -> Result<(), String> {
    let _turn = lock(&DOWNLOAD);
    if path.exists() {
        return Ok(());
    }
    let mut force = false;
    let bytes = loop {
        let token = access_token(force)?;
        throttle();
        let response = stream_http()
            .get(format!("{API_URL}/streams/{id}"))
            .bearer_auth(token)
            .send()
            .map_err(|e| format!("flux Crossfade injoignable : {e}"))?;
        let status = response.status().as_u16();
        if status == 401 && !force {
            force = true;
            continue;
        }
        if status != 200 {
            return Err(format!("flux Crossfade refusé ({status})"));
        }
        break response.bytes().map_err(|e| format!("flux Crossfade coupé : {e}"))?;
    };
    if bytes.is_empty() {
        return Err("flux Crossfade vide".to_string());
    }
    paths::write_private(path, &bytes).map_err(|e| format!("flux Crossfade non gardé : {e}"))?;
    if let Some(folder) = path.parent() {
        prune(folder);
    }
    Ok(())
}

fn sniff(head: &[u8]) -> &'static str {
    match head {
        [0x1A, 0x45, 0xDF, 0xA3, ..] => "audio/webm",
        [b'O', b'g', b'g', b'S', ..] => "audio/ogg",
        [b'f', b'L', b'a', b'C', ..] => "audio/flac",
        [b'I', b'D', b'3', ..] | [0xFF, 0xE0..=0xFF, ..] => "audio/mpeg",
        [_, _, _, _, b'f', b't', b'y', b'p', ..] => "audio/mp4",
        _ => "application/octet-stream",
    }
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("en-tête valide")
}

fn refuse(request: Request, status: u16, reason: &str) {
    let _ = request.respond(Response::from_string(reason).with_status_code(status));
}

/// « bytes=a-b », « bytes=a- » ou « bytes=-n » : la vue web en a besoin pour avancer dans le titre.
fn range_of(request: &Request, length: u64) -> Option<(u64, u64)> {
    let value = request.headers().iter().find(|h| h.field.equiv("Range"))?.value.as_str().to_string();
    let (start, end) = value.strip_prefix("bytes=")?.split(',').next()?.split_once('-')?;
    let (start, end) = match (start.trim(), end.trim()) {
        ("", suffix) => {
            let suffix: u64 = suffix.parse().ok()?;
            (length.saturating_sub(suffix), length - 1)
        }
        (start, "") => (start.parse().ok()?, length - 1),
        (start, end) => (start.parse().ok()?, end.parse::<u64>().ok()?.min(length - 1)),
    };
    (start <= end && start < length).then_some((start, end))
}

pub fn serve_stream(request: Request, id: &str, url: &Url) {
    let keyed = url.query_pairs().any(|(key, value)| key == "k" && value == stream_key());
    if !keyed || !valid_id(id) {
        refuse(request, 403, "");
        return;
    }
    let Some(path) = stream_folder().map(|folder| folder.join(id)) else {
        refuse(request, 500, "");
        return;
    };
    if let Err(error) = download(id, &path) {
        eprintln!("[sbm] {error}");
        refuse(request, 502, "");
        return;
    }
    let Ok(mut file) = fs::File::open(&path) else {
        refuse(request, 500, "");
        return;
    };
    let length = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut head = [0u8; 12];
    let read = file.read(&mut head).unwrap_or(0);
    let content_type = sniff(&head[..read]);
    let range = if length > 0 { range_of(&request, length) } else { None };
    let (status, start, end): (u16, u64, u64) = match range {
        Some((start, end)) => (206, start, end),
        None => (200, 0, length.saturating_sub(1)),
    };
    if file.seek(SeekFrom::Start(start)).is_err() {
        refuse(request, 500, "");
        return;
    }
    let size = if length == 0 { 0 } else { end - start + 1 };
    let mut headers = vec![
        header("Content-Type", content_type),
        header("Accept-Ranges", "bytes"),
        header("Cache-Control", "no-store"),
    ];
    if status == 206 {
        headers.push(header("Content-Range", &format!("bytes {start}-{end}/{length}")));
    }
    let response = Response::new(tiny_http::StatusCode(status), headers, file.take(size), Some(size as usize), None);
    if let Err(error) = request.respond(response) {
        eprintln!("[sbm] flux non envoyé : {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_audio_containers() {
        assert_eq!(sniff(&[0x1A, 0x45, 0xDF, 0xA3, 0]), "audio/webm");
        assert_eq!(sniff(b"OggS\0\0"), "audio/ogg");
        assert_eq!(sniff(b"\0\0\0\x20ftypM4A "), "audio/mp4");
        assert_eq!(sniff(b"ID3\x04"), "audio/mpeg");
    }

    #[test]
    fn rejects_unsafe_ids() {
        assert!(valid_id("a1B2-c_3"));
        assert!(!valid_id("../secret"));
        assert!(!valid_id(""));
    }
}
