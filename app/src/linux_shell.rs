//! Linux : WebKitGTK n'a pas Widevine, le lecteur Spotify n'y joue rien. L'interface s'ouvre donc dans Chrome
//! (ou un navigateur de la même famille) en mode app, et parle à Rust par le serveur local au lieu de `window.ipc`.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use oauth2::url::Url;
use tiny_http::{Header, Method, Request, Response};

use crate::audio::FxEvent;
use crate::auth::Auth;
use crate::config::{APP_NAME, ORIGIN};
use crate::{AppEvent, Native, api, haptic, native_message, update};

/// Variable pour imposer un navigateur précis (chemin ou nom dans le PATH).
const BROWSER_VARIABLE: &str = "SPOTIRUST_BROWSER";
/// Chrome d'abord : c'est lui qui embarque Widevine partout. Chromium ne l'a pas sur toutes les distributions.
const BROWSERS: [&str; 9] = [
    "google-chrome-stable",
    "google-chrome",
    "brave-browser",
    "microsoft-edge-stable",
    "microsoft-edge",
    "vivaldi-stable",
    "vivaldi",
    "chromium",
    "chromium-browser",
];
const WINDOW_SIZE: &str = "1180,760";
const KEY_BYTES: usize = 16;
const BODY_LIMIT: u64 = 32 * 1024 * 1024;
const BACKLOG_LIMIT: usize = 500;
const BROWSER_POLL: Duration = Duration::from_millis(500);
const SSE_HEAD: &str = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n";

#[derive(Clone)]
pub struct Proxy(Sender<AppEvent>);

impl Proxy {
    pub fn send_event(&self, event: AppEvent) -> Result<(), AppEvent> {
        self.0.send(event).map_err(|error| error.0)
    }
}

pub fn channel() -> (Proxy, Receiver<AppEvent>) {
    let (sender, receiver) = mpsc::channel();
    (Proxy(sender), receiver)
}

/// Les flux d'événements ouverts par la page, et ce qui attend qu'elle se connecte.
pub struct Hub {
    key: String,
    key_given: AtomicBool,
    clients: Mutex<Vec<Box<dyn Write + Send>>>,
    backlog: Mutex<VecDeque<String>>,
}

fn random_key() -> std::io::Result<String> {
    let mut bytes = [0u8; KEY_BYTES];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn header_value<'a>(request: &'a Request, name: &'static str) -> Option<&'a str> {
    request.headers().iter().find(|header| header.field.equiv(name)).map(|header| header.value.as_str())
}

fn same_key(given: &str, expected: &str) -> bool {
    given.len() == expected.len() && given.bytes().zip(expected.bytes()).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

fn answer(request: Request, status: u16, body: &str) {
    let response = Response::from_string(body)
        .with_status_code(status)
        .with_header(Header::from_bytes("Cache-Control", "no-store").expect("en-tête statique valide"));
    if let Err(error) = request.respond(response) {
        eprintln!("[ipc] réponse non envoyée : {error}");
    }
}

/// Une ligne `data:` par ligne du message : le flux coupe les événements sur les retours à la ligne.
fn sse_frame(message: &str) -> String {
    let mut frame: String = message.split('\n').map(|line| format!("data: {line}\n")).collect();
    frame.push('\n');
    frame
}

impl Hub {
    pub fn new() -> std::io::Result<Arc<Self>> {
        Ok(Arc::new(Self {
            key: random_key()?,
            key_given: AtomicBool::new(false),
            clients: Mutex::new(Vec::new()),
            backlog: Mutex::new(VecDeque::new()),
        }))
    }

    /// Envoie un message à la page ; gardé pour plus tard si elle n'écoute pas encore.
    fn push(&self, message: &str) {
        let frame = sse_frame(message);
        let mut clients = self.clients.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        clients.retain_mut(|client| client.write_all(frame.as_bytes()).and_then(|()| client.flush()).is_ok());
        if clients.is_empty() {
            let mut backlog = self.backlog.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if backlog.len() == BACKLOG_LIMIT {
                backlog.pop_front();
            }
            backlog.push_back(frame);
        }
    }

    fn open_stream(&self, request: Request) {
        let mut writer = request.into_writer();
        let mut clients = self.clients.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut backlog = self.backlog.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut ready = writer.write_all(SSE_HEAD.as_bytes()).is_ok();
        while ready && let Some(frame) = backlog.pop_front() {
            ready = writer.write_all(frame.as_bytes()).is_ok();
        }
        if ready && writer.flush().is_ok() {
            clients.push(writer);
        }
    }

    /// Prend les adresses du canal ; rend la requête au serveur si elle ne le concerne pas.
    /// Seule la page de l'app y a accès : origine vérifiée, puis une clé qui n'est donnée qu'une fois.
    pub fn route(&self, mut request: Request, url: &Url, dispatch: &dyn Fn(&str)) -> Option<Request> {
        let from_app = header_value(&request, "Origin") == Some(ORIGIN);
        match (request.method(), url.path()) {
            (Method::Post, "/ipc-key") => {
                if !from_app || self.key_given.swap(true, Ordering::SeqCst) {
                    answer(request, 403, "");
                } else {
                    answer(request, 200, &self.key);
                }
            }
            (Method::Post, "/ipc") => {
                let keyed = header_value(&request, "X-Ipc-Key").is_some_and(|key| same_key(key, &self.key));
                if !from_app || !keyed {
                    answer(request, 403, "");
                    return None;
                }
                let mut body = String::new();
                if let Err(error) = request.as_reader().take(BODY_LIMIT).read_to_string(&mut body) {
                    eprintln!("[ipc] lot illisible : {error}");
                    answer(request, 400, "");
                    return None;
                }
                match serde_json::from_str::<Vec<&serde_json::value::RawValue>>(&body) {
                    Ok(messages) => {
                        for message in messages {
                            dispatch(message.get());
                        }
                        answer(request, 204, "");
                    }
                    Err(error) => {
                        eprintln!("[ipc] lot illisible : {error}");
                        answer(request, 400, "");
                    }
                }
            }
            (Method::Get, "/events") => {
                let keyed = url.query_pairs().any(|(name, value)| name == "k" && same_key(&value, &self.key));
                let same_site = header_value(&request, "Sec-Fetch-Site").is_none_or(|site| site == "same-origin");
                if keyed && same_site {
                    self.open_stream(request);
                } else {
                    answer(request, 403, "");
                }
            }
            _ => return Some(request),
        }
        None
    }
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let candidate = PathBuf::from(name);
    if candidate.is_absolute() {
        return candidate.is_file().then_some(candidate);
    }
    std::env::split_paths(&std::env::var_os("PATH")?).map(|folder| folder.join(name)).find(|path| path.is_file())
}

fn find_browser() -> Option<PathBuf> {
    if let Ok(chosen) = std::env::var(BROWSER_VARIABLE) {
        return find_in_path(&chosen);
    }
    BROWSERS.iter().find_map(|name| find_in_path(name))
}

fn launch_browser() -> Result<Child, String> {
    let browser = find_browser().ok_or("Google Chrome introuvable : installe-le (ou Chromium, Brave, Edge) pour lancer SpotiRust")?;
    let profile = crate::paths::web_data_dir().ok_or("dossier personnel introuvable")?.join("Chrome");
    println!("[app] interface ouverte dans {}", browser.display());
    let mut command = Command::new(&browser);
    // Sans canal DevTools, la page s'ouvre quand même : seule la vitesse de lecture manquera.
    let devtools = crate::linux_devtools::prepare(&mut command).inspect_err(|error| eprintln!("[app] canal DevTools indisponible : {error}")).ok();
    let child = command
        .arg(format!("--app={ORIGIN}/"))
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg(format!("--class={APP_NAME}"))
        .arg(format!("--window-size={WINDOW_SIZE}"))
        .args(["--autoplay-policy=no-user-gesture-required", "--no-first-run", "--no-default-browser-check"])
        .spawn()
        .map_err(|error| format!("{} ne démarre pas : {error}", browser.display()))?;
    if let Some(devtools) = devtools {
        devtools.inject_into_frames(crate::frame_script());
    }
    Ok(child)
}

/// Demande à Chrome de se fermer proprement : tué net, il proposerait de restaurer la session au prochain lancement.
fn close_browser(child: &Mutex<Child>) {
    let mut child = child.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if matches!(child.try_wait(), Ok(None)) {
        let asked = Command::new("kill").args(["-TERM", &child.id().to_string()]).status().is_ok_and(|status| status.success());
        if !asked && let Err(error) = child.kill() {
            eprintln!("[app] navigateur non fermé : {error}");
        }
    }
}

pub fn run(inbox: Receiver<AppEvent>, hub: Arc<Hub>, proxy: Proxy, auth: Arc<Auth>) -> Result<(), Box<dyn std::error::Error>> {
    let child = Arc::new(Mutex::new(launch_browser()?));
    let watched = Arc::clone(&child);
    thread::spawn(move || {
        loop {
            thread::sleep(BROWSER_POLL);
            let ended = watched.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).try_wait();
            if !matches!(ended, Ok(None)) {
                // L'app se ferme avec sa fenêtre.
                let _ = proxy.send_event(AppEvent::Close);
                return;
            }
        }
    });
    for event in inbox {
        match event {
            AppEvent::Close => break,
            AppEvent::Fx(FxEvent::Beat(pulse)) => haptic::pulse(pulse),
            AppEvent::Haptic(kind) => haptic::play(kind),
            AppEvent::RadioFind { id, .. } => hub.push(&Native::Resolve(id, r#"{"error":"view"}"#.to_string()).json()),
            other => {
                if let Some(message) = native_message(other, &auth) {
                    hub.push(&message.json());
                }
            }
        }
    }
    api::flush();
    close_browser(&child);
    update::apply_pending();
    Ok(())
}
