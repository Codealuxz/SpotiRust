use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use oauth2::reqwest;
use oauth2::url::Url;
use serde::Deserialize;
use serde::de::IgnoredAny;
use serde_json::{Map, Value, json};

use crate::auth::{Auth, AuthError};
use crate::config::API_BASE;
use crate::shelf;

const MAX_ATTEMPTS: u32 = 3;
const SERVER_ERROR_DELAY: Duration = Duration::from_millis(1500);
const MAX_RATE_LIMIT_WAIT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const ALLOWED_METHODS: [&str; 4] = ["GET", "PUT", "POST", "DELETE"];
const IMAGE_PATH_SUFFIX: &str = "/images";
const API_PATH_PREFIX: &str = "/v1/";
const STATUS_NETWORK_ERROR: u16 = 0;
const STATUS_NOT_MODIFIED: u16 = 304;
const STATUS_UNAUTHORIZED: u16 = 401;
const STATUS_RATE_LIMITED: u16 = 429;
// Espacement minimal entre deux appels : trois par seconde, sous le quota de développement.
// Spotify compte sur une fenêtre glissante ; envoyer plus vite ne fait qu'empiler des refus.
const MIN_REQUEST_INTERVAL: Duration = Duration::from_millis(340);
// Une pause courte fait patienter la file ; au-delà, l'app se bloque elle-même (cf. `block`).
const MAX_PAUSE: Duration = Duration::from_secs(60);
// Budget de lectures sur la fenêtre glissante de Spotify, volontairement sous son quota :
// l'app se retient avant d'être refusée, un refus pouvant valoir une demi-heure de blocage.
const BUDGET_WINDOW: Duration = Duration::from_secs(30);
const BUDGET_READS: usize = 40;
// Refus sans délai annoncé : on s'abstient au moins le temps d'une fenêtre.
const DEFAULT_BLOCK: Duration = BUDGET_WINDOW;
// Mémoire des réponses : elle sert les lectures encore valides sans réseau, et les requêtes conditionnelles (If-None-Match) pour le reste.
// Tenue ici plutôt que dans la vue web : un seul exemplaire du catalogue, en texte brut.
// Cette partie-ci, en mémoire vive, ne garde que les réponses servies récemment ; le disque (`shelf`) garde tout le reste.
const CACHE_MAX: usize = 400;
const CACHE_BYTES: usize = 6 * 1024 * 1024;
// Les réponses durables vont aussi sur le disque : elles survivent à un redémarrage et à un blocage de Spotify.
const STORE_MIN_LIFETIME: Duration = Duration::from_secs(5 * MINUTE);
const MINUTE: u64 = 60;
const HOUR: u64 = 60 * MINUTE;
const PLAYER_PREFIX: &str = "/v1/me/player";
const HISTORY_PATH: &str = "/v1/me/player/recently-played";
const PLAYLISTS_PATH: &str = "/v1/me/playlists";
// Route unique de la bibliothèque (titres, albums, playlists) : y enregistrer une playlist change la liste des playlists.
const LIBRARY_PATH: &str = "/v1/me/library";
const PLAYLIST_PREFIX: &str = "/v1/playlists/";
// Durée de validité d'une réponse, en secondes, selon ce qu'elle décrit ; le premier préfixe reconnu l'emporte.
// L'état du lecteur n'est jamais gardé, sauf la file d'attente, le temps que les panneaux qui la lisent au même moment se la partagent.
const LIFETIMES: [(&str, u64); 10] = [
    (HISTORY_PATH, MINUTE),
    ("/v1/me/player/queue", 1),
    (PLAYER_PREFIX, 0),
    ("/v1/me/top/", 6 * HOUR),
    (PLAYLISTS_PATH, 15 * MINUTE),
    ("/v1/me/", 5 * MINUTE),
    ("/v1/me", 6 * HOUR),
    (PLAYLIST_PREFIX, 5 * MINUTE),
    ("/v1/search", 30 * MINUTE),
    ("/v1/recommendations", 30 * MINUTE),
];
// Catalogue (albums, artistes, titres) : il ne change pour ainsi dire jamais.
const DEFAULT_LIFETIME: u64 = 24 * HOUR;
const PERSONAL_PREFIXES: [&str; 3] = ["/v1/me/", PLAYLIST_PREFIX, "/v1/users/"];
// Ce qu'une écriture dans la bibliothèque ne peut pas changer.
const STABLE_PREFIXES: [&str; 2] = ["/v1/me/top/", PLAYLISTS_PATH];
const NULL_BODY: &str = "null";

#[derive(Deserialize)]
pub struct ApiRequest {
    pub id: u64,
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub query: Map<String, Value>,
    pub body: Option<Value>,
    /// Pendant une pause imposée par Spotify : la dernière réponse connue, sans toucher au réseau.
    #[serde(default, rename = "cachedOnly")]
    pub cached_only: bool,
}

pub struct ApiResponse {
    pub status: u16,
    /// Texte JSON tel que Spotify l'a envoyé : il traverse l'app sans être reconstruit.
    pub body: Arc<str>,
    /// Délai imposé par Spotify après un refus pour trop de requêtes, en secondes.
    pub retry_after: Option<u64>,
}

impl ApiResponse {
    fn local(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            body: json!({ "error": { "message": message.into() } }).to_string().into(),
            retry_after: None,
        }
    }
}

// Un seul robinet pour toute l'app : les appels partent les uns après les autres,
// et un 429 met la file entière en pause au lieu de laisser les autres fils insister.
struct Gate {
    next: Instant,
    paused_until: Option<Instant>,
    /// Fin du blocage imposé par Spotify : d'ici là, plus rien ne part vers lui.
    blocked_until: Option<Instant>,
    /// Instants des derniers envois, pour le budget de la fenêtre glissante.
    recent: VecDeque<Instant>,
}

impl Gate {
    /// Instant où le budget rend une place, s'il est épuisé.
    fn budget_frees_at(&mut self, now: Instant) -> Option<Instant> {
        while self.recent.front().is_some_and(|sent| now.duration_since(*sent) >= BUDGET_WINDOW) {
            self.recent.pop_front();
        }
        (self.recent.len() >= BUDGET_READS).then(|| self.recent[self.recent.len() - BUDGET_READS] + BUDGET_WINDOW)
    }
}

static GATE: OnceLock<(Mutex<Gate>, Condvar)> = OnceLock::new();

fn gate() -> &'static (Mutex<Gate>, Condvar) {
    GATE.get_or_init(|| {
        (
            Mutex::new(Gate {
                next: Instant::now(),
                paused_until: None,
                blocked_until: None,
                recent: VecDeque::new(),
            }),
            Condvar::new(),
        )
    })
}

// Une commande (lecture, pause, file) ne respecte que les pauses imposées : elle n'attend pas derrière les lectures.
fn wait_turn(urgent: bool) {
    let (lock, signal) = gate();
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut announced = false;
    loop {
        let now = Instant::now();
        let floor = match state.paused_until {
            Some(until) if until > now => until,
            _ => now,
        };
        let budget = state.budget_frees_at(now);
        let slot = if urgent { floor } else { state.next.max(floor).max(budget.unwrap_or(now)) };
        if slot <= now {
            state.next = now + MIN_REQUEST_INTERVAL;
            state.recent.push_back(now);
            return;
        }
        if !urgent && !announced && let Some(frees) = budget {
            announced = true;
            println!("[api] budget de requêtes atteint, lectures retenues {} s", (frees - now).as_secs() + 1);
        }
        let (guard, _) = signal
            .wait_timeout(state, slot - now)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state = guard;
    }
}

fn pause_queue(wait: Duration) {
    let (lock, _) = gate();
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let until = Instant::now() + wait.min(MAX_PAUSE);
    if state.paused_until.is_none_or(|current| current < until) {
        state.paused_until = Some(until);
    }
}

/// Bloque tout envoi jusqu'à la fin du délai imposé par Spotify : insister ne ferait que le rallonger.
fn block(wait: Duration) {
    let (lock, _) = gate();
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let until = Instant::now() + wait;
    if state.blocked_until.is_none_or(|current| current < until) {
        state.blocked_until = Some(until);
    }
}

/// Secondes restantes du blocage imposé par Spotify, s'il court encore.
pub fn blocked_seconds() -> Option<u64> {
    let (lock, _) = gate();
    let state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let left = state.blocked_until?.checked_duration_since(Instant::now())?;
    Some(left.as_secs() + 1)
}

/// Requêtes parties sur la fenêtre glissante, le budget que l'app s'accorde, sa durée et le blocage en cours.
pub fn usage() -> Value {
    let (lock, _) = gate();
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = Instant::now();
    state.budget_frees_at(now);
    let blocked = state.blocked_until.and_then(|until| until.checked_duration_since(now)).map(|left| left.as_secs() + 1);
    serde_json::json!({
        "sent": state.recent.len(),
        "budget": BUDGET_READS,
        "windowSeconds": BUDGET_WINDOW.as_secs(),
        "blockedSeconds": blocked,
    })
}

// Relevé des appels réellement partis vers Spotify, par route : il dit qui consomme le quota avant un blocage.
const TALLY_EVERY: Duration = Duration::from_secs(10 * MINUTE);
const TALLY_TOP: usize = 8;

struct Tally {
    since: Instant,
    total: u32,
    routes: HashMap<String, u32>,
}

static TALLY: OnceLock<Mutex<Tally>> = OnceLock::new();

fn route_of(path: &str) -> String {
    path.split('/')
        .map(|part| if part.len() >= 16 || part.chars().all(|c| c.is_ascii_digit()) && !part.is_empty() { ":id" } else { part })
        .collect::<Vec<_>>()
        .join("/")
}

fn tally_summary(tally: &Tally) -> String {
    let mut routes: Vec<_> = tally.routes.iter().collect();
    routes.sort_by(|a, b| b.1.cmp(a.1));
    let top: Vec<String> = routes.iter().take(TALLY_TOP).map(|(route, count)| format!("{count} {route}")).collect();
    format!("{} requêtes en {} min : {}", tally.total, tally.since.elapsed().as_secs() / MINUTE, top.join(", "))
}

fn count_request(method: &str, path: &str) {
    let lock = TALLY.get_or_init(|| Mutex::new(Tally { since: Instant::now(), total: 0, routes: HashMap::new() }));
    let mut tally = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    tally.total += 1;
    *tally.routes.entry(format!("{method} {}", route_of(path))).or_default() += 1;
    if tally.since.elapsed() >= TALLY_EVERY {
        println!("[api] relevé : {}", tally_summary(&tally));
        *tally = Tally { since: Instant::now(), total: 0, routes: HashMap::new() };
    }
}

fn print_tally() {
    if let Some(lock) = TALLY.get() {
        let tally = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        println!("[api] relevé avant le refus : {}", tally_summary(&tally));
    }
}

fn budget_spent() -> bool {
    let (lock, _) = gate();
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    state.budget_frees_at(Instant::now()).is_some()
}

/// Le quota est compté par app Spotify : en changer repart d'un compteur neuf.
pub fn lift_block() {
    let (lock, _) = gate();
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    state.blocked_until = None;
    state.recent.clear();
}

struct Cached {
    etag: Option<String>,
    body: Arc<str>,
    /// Fin de validité, en millisecondes depuis 1970 : la même valeur que sur le disque.
    until: u64,
}

#[derive(Default)]
struct Store {
    entries: HashMap<String, Cached>,
    order: VecDeque<String>,
    bytes: usize,
}

impl Store {
    fn insert(&mut self, key: &str, cached: Cached) {
        self.remove(key);
        while self.entries.len() >= CACHE_MAX || self.bytes + cached.body.len() > CACHE_BYTES {
            let Some(oldest) = self.order.pop_front() else { break };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.bytes -= removed.body.len();
            }
        }
        self.order.push_back(key.to_string());
        self.bytes += cached.body.len();
        self.entries.insert(key.to_string(), cached);
    }

    fn remove(&mut self, key: &str) {
        if let Some(previous) = self.entries.remove(key) {
            self.bytes -= previous.body.len();
            self.order.retain(|known| known != key);
        }
    }

    // Une réponse resservie redevient la plus récente : les plus anciennes partent en premier.
    fn touch(&mut self, key: &str) {
        self.order.retain(|known| known != key);
        self.order.push_back(key.to_string());
    }
}

static STORE: OnceLock<Mutex<Store>> = OnceLock::new();
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

fn store() -> MutexGuard<'static, Store> {
    STORE
        .get_or_init(|| Mutex::new(Store::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// À la fermeture : ce qui attendait encore son enregistrement part sur le disque.
pub fn flush() {
    shelf::flush();
}

fn lifetime_of(path: &str) -> Duration {
    let seconds = LIFETIMES
        .iter()
        .find(|(prefix, _)| path.starts_with(prefix))
        .map_or(DEFAULT_LIFETIME, |(_, seconds)| *seconds);
    Duration::from_secs(seconds)
}

/// Copie d'une réponse, quel que soit son âge : la mémoire vive d'abord, sinon le disque, dont la lecture est alors gardée sous la main.
fn recall(key: &str) -> Option<(Option<String>, u64, Arc<str>)> {
    let mut store = store();
    if let Some(cached) = store.entries.get(key) {
        return Some((cached.etag.clone(), cached.until, cached.body.clone()));
    }
    let mut shelved = shelf::get(key)?;
    // Copies gardées avant l'allègement des réponses : elles le sont à la relecture.
    if let Some(light) = lighten(&shelved.body) {
        shelved.body = Arc::from(light);
    }
    if shelved.body.len() <= CACHE_BYTES {
        store.insert(key, Cached { etag: shelved.etag.clone(), body: shelved.body.clone(), until: shelved.until });
    }
    Some((shelved.etag, shelved.until, shelved.body))
}

fn cached_etag(key: &str) -> Option<String> {
    recall(key)?.0
}

fn stale_body(key: &str) -> Option<Arc<str>> {
    Some(recall(key)?.2)
}

fn fresh_body(key: &str) -> Option<Arc<str>> {
    let (_, until, body) = recall(key)?;
    if until <= now_ms() {
        return None;
    }
    store().touch(key);
    Some(body)
}

fn remember(key: &str, etag: Option<String>, body: &Arc<str>, lifetime: Duration) {
    let until = now_ms() + lifetime.as_millis() as u64;
    if lifetime >= STORE_MIN_LIFETIME {
        shelf::put(key, etag.clone(), until, body);
    }
    if body.len() <= CACHE_BYTES {
        store().insert(key, Cached { etag, body: body.clone(), until });
    }
}

// Réponse 304 : la copie locale est confirmée et repart pour une durée de validité entière.
fn revalidated(key: &str, lifetime: Duration) -> Option<Arc<str>> {
    let (_, _, body) = recall(key)?;
    let until = now_ms() + lifetime.as_millis() as u64;
    let mut store = store();
    if let Some(cached) = store.entries.get_mut(key) {
        cached.until = until;
        store.touch(key);
    }
    drop(store);
    shelf::set_until(key, until);
    Some(body)
}

// Une écriture ne fait relire que ce qu'elle a pu changer : la playlist touchée, ou la bibliothèque hors listes stables.
// Le catalogue, que l'utilisateur ne peut pas modifier, reste valide. La copie est gardée pour la requête conditionnelle.
fn expire_after_write(path: &str) {
    let playlist = path
        .strip_prefix(PLAYLIST_PREFIX)
        .map(|rest| &path[..PLAYLIST_PREFIX.len() + rest.find('/').unwrap_or(rest.len())]);
    let touched = |known: &str| {
        if path.starts_with(PLAYER_PREFIX) {
            known.starts_with(PLAYER_PREFIX) && !known.starts_with(HISTORY_PATH)
        } else if playlist.is_some() || path.contains("/playlists") {
            known.starts_with(PLAYLISTS_PATH) || playlist.is_some_and(|playlist| known.starts_with(playlist))
        } else {
            PERSONAL_PREFIXES.iter().any(|prefix| known.starts_with(prefix))
                && !STABLE_PREFIXES.iter().any(|prefix| known.starts_with(prefix))
        }
    };
    let touched_key = |key: &str| key.strip_prefix(API_BASE).is_some_and(&touched);
    for (key, cached) in store().entries.iter_mut() {
        if touched_key(key) {
            cached.until = 0;
            cached.etag = None;
        }
    }
    shelf::expire(touched_key);
}

fn saves_playlist(request: &ApiRequest) -> bool {
    const PLAYLIST_URI: &str = "spotify:playlist:";
    request.query.values().any(|value| value.as_str().is_some_and(|uris| uris.contains(PLAYLIST_URI)))
        || request.body.as_ref().is_some_and(|body| body.to_string().contains(PLAYLIST_URI))
}

/// Périme les réponses d'une route (« /v1/me/tracks ») : le prochain appel repart chez Spotify.
pub fn expire_path(path: &str) {
    let touched_key = |key: &str| key.strip_prefix(API_BASE).is_some_and(|known| known.starts_with(path));
    for (key, cached) in store().entries.iter_mut() {
        if touched_key(key) {
            cached.until = 0;
            cached.etag = None;
        }
    }
    shelf::expire(touched_key);
}

/// Vide les réponses gardées sans toucher au frein des requêtes : rien ne repart plus vite qu'avant.
pub fn clear_responses() {
    *store() = Store::default();
    shelf::clear();
}

/// Au changement de compte : la mémoire vive repart vide, le disque du nouveau compte prend le relais.
pub fn forget_memory() {
    *store() = Store::default();
}

#[cfg(test)]
fn clear_cache() {
    *store() = Store::default();
    shelf::clear();
    let (lock, _) = gate();
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    state.paused_until = None;
}

pub fn new_http_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::ClientBuilder::new()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())
}

/// Listes de pays et liens externes : lourds, jamais lus par l'interface.
pub const UNUSED_FIELDS: [&str; 4] = ["available_markets", "external_ids", "external_urls", "preview_url"];

fn strip_unused(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            for field in UNUSED_FIELDS {
                fields.remove(field);
            }
            fields.values_mut().for_each(strip_unused);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_unused),
        _ => {}
    }
}

fn lighten(text: &str) -> Option<String> {
    if !UNUSED_FIELDS.iter().any(|field| text.contains(field)) {
        return None;
    }
    let mut value: Value = serde_json::from_str(text).ok()?;
    strip_unused(&mut value);
    Some(value.to_string())
}

fn is_safe_path(path: &str) -> bool {
    path.starts_with(API_PATH_PREFIX)
        && !path.contains("..")
        && path.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '.' | ':' | ',')
        })
}

fn build_url(request: &ApiRequest) -> Result<Url, String> {
    if !is_safe_path(&request.path) {
        return Err("chemin d'API refusé".to_string());
    }
    let mut url = Url::parse(&format!("{API_BASE}{}", request.path)).map_err(|e| e.to_string())?;
    for (key, value) in &request.query {
        let text = match value {
            Value::String(text) => text.clone(),
            Value::Number(number) => number.to_string(),
            Value::Bool(flag) => flag.to_string(),
            _ => return Err(format!("paramètre {key} invalide")),
        };
        url.query_pairs_mut().append_pair(key, &text);
    }
    Ok(url)
}

fn retry_after(response: &reqwest::blocking::Response) -> Option<Duration> {
    response
        .headers()
        .get("retry-after")?
        .to_str()
        .ok()?
        .parse::<u64>()
        .ok()
        .map(Duration::from_secs)
}

pub fn call(auth: &Auth, http: &reqwest::blocking::Client, request: &ApiRequest) -> ApiResponse {
    let method = request.method.to_ascii_uppercase();
    if !ALLOWED_METHODS.contains(&method.as_str()) {
        return ApiResponse::local(STATUS_NETWORK_ERROR, "méthode refusée");
    }
    let url = match build_url(request) {
        Ok(url) => url,
        Err(error) => return ApiResponse::local(STATUS_NETWORK_ERROR, error),
    };
    let method = match reqwest::Method::from_bytes(method.as_bytes()) {
        Ok(method) => method,
        Err(error) => return ApiResponse::local(STATUS_NETWORK_ERROR, error.to_string()),
    };
    let cache_key = url.as_str().to_string();
    let reading = method == reqwest::Method::GET;
    let lifetime = lifetime_of(&request.path);
    let served = |body| ApiResponse { status: 200, body, retry_after: None };
    if reading && request.cached_only {
        return stale_body(&cache_key)
            .map_or_else(|| ApiResponse::local(STATUS_RATE_LIMITED, "aucune copie locale"), served);
    }
    if reading && let Some(body) = fresh_body(&cache_key) {
        return served(body);
    }
    if let Some(left) = blocked_seconds() {
        return match stale_body(&cache_key).filter(|_| reading) {
            Some(body) => served(body),
            None => ApiResponse { retry_after: Some(left), ..ApiResponse::local(STATUS_RATE_LIMITED, "trop de requêtes") },
        };
    }
    // Budget épuisé : une copie un peu ancienne vaut mieux qu'une attente.
    if reading && budget_spent() && let Some(body) = stale_body(&cache_key) {
        return served(body);
    }

    let mut last = ApiResponse::local(STATUS_NETWORK_ERROR, "aucune tentative");
    for _ in 0..MAX_ATTEMPTS {
        let token = match auth.access_token() {
            Ok(token) => token,
            Err(AuthError::LoggedOut) => {
                return ApiResponse::local(STATUS_UNAUTHORIZED, "logged_out");
            }
            Err(AuthError::Failed(error)) => {
                return ApiResponse::local(STATUS_NETWORK_ERROR, error);
            }
        };
        wait_turn(method != reqwest::Method::GET);
        // Un refus a pu tomber pendant l'attente : les appels qui patientaient derrière ne partent plus.
        if let Some(left) = blocked_seconds() {
            return ApiResponse { retry_after: Some(left), ..ApiResponse::local(STATUS_RATE_LIMITED, "trop de requêtes") };
        }
        let mut builder = http.request(method.clone(), url.clone()).bearer_auth(token);
        if method == reqwest::Method::GET
            && let Some(etag) = cached_etag(&cache_key)
        {
            builder = builder.header("If-None-Match", etag);
        }
        builder = match &request.body {
            // Pochette de playlist : Spotify attend le JPEG en base64 tel quel, pas du JSON.
            Some(Value::String(image)) if request.path.ends_with(IMAGE_PATH_SUFFIX) => builder
                .header("Content-Type", "image/jpeg")
                .body(image.clone()),
            Some(body) => builder
                .header("Content-Type", "application/json")
                .body(body.to_string()),
            // Spotify exige un Content-Length même sur un PUT sans corps.
            None if method != reqwest::Method::GET => builder.header("Content-Length", "0"),
            None => builder,
        };
        count_request(method.as_str(), &request.path);
        let response = match builder.send() {
            Ok(response) => response,
            Err(error) => {
                last = ApiResponse::local(STATUS_NETWORK_ERROR, error.to_string());
                thread::sleep(SERVER_ERROR_DELAY);
                continue;
            }
        };
        let status = response.status();
        let wait = retry_after(&response);
        let etag = response
            .headers()
            .get("etag")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        // Spotify ne compte pas les 304 dans le quota : la copie locale resservira le corps.
        if status.as_u16() == STATUS_NOT_MODIFIED {
            return match revalidated(&cache_key, lifetime) {
                Some(body) => served(body),
                None => ApiResponse::local(
                    STATUS_NETWORK_ERROR,
                    "réponse 304 sans copie locale",
                ),
            };
        }
        // Le texte est seulement validé, sauf s'il porte des champs inutiles : retirés, ils divisent son poids par deux
        // dans le cache et dans la page.
        let body: Arc<str> = response
            .text()
            .ok()
            .and_then(|text| lighten(&text).or_else(|| serde_json::from_str::<IgnoredAny>(&text).is_ok().then_some(text)))
            .map_or_else(|| Arc::from(NULL_BODY), Arc::from);
        // Une réponse vide n'est jamais gardée : resservie plus tard, elle casserait les vues qui attendent des données.
        if status.is_success() && reading && &*body != NULL_BODY && (etag.is_some() || !lifetime.is_zero()) {
            remember(&cache_key, etag, &body, lifetime);
        }
        last = ApiResponse {
            status: status.as_u16(),
            body,
            retry_after: wait
                .filter(|_| status.as_u16() == STATUS_RATE_LIMITED)
                .map(|wait| wait.as_secs()),
        };
        if status.as_u16() == STATUS_UNAUTHORIZED {
            auth.invalidate_access();
        } else if status.as_u16() == STATUS_RATE_LIMITED {
            match wait {
                Some(wait) if wait <= MAX_RATE_LIMIT_WAIT => {
                    pause_queue(wait);
                    thread::sleep(wait);
                }
                _ => {
                    block(wait.unwrap_or(DEFAULT_BLOCK));
                    print_tally();
                    println!(
                        "[api] trop de requêtes, délai imposé : {} s",
                        wait.map_or(0, |wait| wait.as_secs())
                    );
                    break;
                }
            }
        } else if status.is_server_error() {
            thread::sleep(SERVER_ERROR_DELAY);
        } else {
            break;
        }
    }
    if !reading {
        expire_after_write(&request.path);
        if request.path.starts_with(LIBRARY_PATH) && saves_playlist(request) {
            expire_path(PLAYLISTS_PATH);
        }
        if method == reqwest::Method::DELETE && (200..300).contains(&last.status) {
            crate::liked::note_removed(request);
        }
    }
    last
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn le_robinet_et_le_cache_se_comportent() {
        let key = "https://api.spotify.com/v1/me/tracks?limit=50";
        let body: Arc<str> = Arc::from("{\"ok\":true}");
        remember(key, Some("\"abc\"".to_string()), &body, lifetime_of("/v1/me/tracks"));
        assert_eq!(cached_etag(key).as_deref(), Some("\"abc\""));
        assert_eq!(fresh_body(key).as_deref(), Some("{\"ok\":true}"));
        let album = "https://api.spotify.com/v1/albums/1";
        remember(album, None, &body, lifetime_of("/v1/albums/1"));
        expire_after_write("/v1/me/tracks");
        assert!(fresh_body(key).is_none());
        assert!(stale_body(key).is_some());
        assert!(fresh_body(album).is_some());
        assert!(revalidated(key, lifetime_of("/v1/me/tracks")).is_some());
        assert!(fresh_body(key).is_some());
        let playlist = "https://api.spotify.com/v1/playlists/abc/items?limit=50";
        remember(playlist, None, &body, lifetime_of("/v1/playlists/abc/items"));
        expire_after_write("/v1/playlists/zzz/items");
        assert!(fresh_body(playlist).is_some());
        expire_after_write("/v1/playlists/abc/items");
        assert!(fresh_body(playlist).is_none());
        assert_eq!(lifetime_of("/v1/me/player"), Duration::ZERO);
        clear_cache();
        assert!(cached_etag(key).is_none());

        wait_turn(false);
        let start = Instant::now();
        wait_turn(false);
        assert!(start.elapsed() >= MIN_REQUEST_INTERVAL / 2);
        let start = Instant::now();
        wait_turn(true);
        assert!(start.elapsed() < MIN_REQUEST_INTERVAL / 2);

        pause_queue(Duration::from_millis(120));
        let start = Instant::now();
        wait_turn(true);
        assert!(start.elapsed() >= Duration::from_millis(80));

        assert!(!budget_spent());
        {
            let mut state = gate().0.lock().unwrap();
            let now = Instant::now();
            state.recent.extend(std::iter::repeat_n(now, BUDGET_READS));
            assert!(state.budget_frees_at(now).is_some_and(|frees| frees > now));
        }
        assert!(budget_spent());
        assert!(blocked_seconds().is_none());
        block(Duration::from_secs(90));
        assert!(blocked_seconds().is_some_and(|left| (89..=91).contains(&left)));
        lift_block();
        assert!(blocked_seconds().is_none() && !budget_spent());
        clear_cache();
    }
}

const COVER_HOSTS: [&str; 2] = [".scdn.co", ".spotifycdn.com"];
const COVER_TIMEOUT: Duration = Duration::from_secs(3);
const COVER_MAX_BYTES: usize = 1024 * 1024;

/// Pochette d'un titre, pour la pastille native. Seules les images servies par Spotify sont téléchargées.
pub fn fetch_cover(http: &reqwest::blocking::Client, address: &str) -> Option<Vec<u8>> {
    let url = Url::parse(address).ok()?;
    let host = url.host_str()?;
    if url.scheme() != "https" || !COVER_HOSTS.iter().any(|suffix| host.ends_with(suffix)) {
        return None;
    }
    let response = http.get(url).timeout(COVER_TIMEOUT).send().ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = response.bytes().ok()?;
    (bytes.len() <= COVER_MAX_BYTES).then(|| bytes.to_vec())
}
