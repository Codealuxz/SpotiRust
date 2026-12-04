// En version finale, pas de console derrière la fenêtre ; `cargo run` la garde pour lire le journal.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod api;
mod apps;
mod audio;
mod auth;
mod config;
mod genres;
mod haptic;
mod liked;
mod lyrics;
mod probe;
mod radio_view;
mod paths;
mod secrets;
mod shelf;
#[cfg(target_os = "macos")]
mod usage;
#[cfg(windows)]
#[path = "usage_win.rs"]
mod usage;
mod server;
mod toast;

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;

#[cfg(target_os = "macos")]
use muda::{Menu, PredefinedMenuItem, Submenu};
use oauth2::reqwest;
use serde::Deserialize;
use serde_json::{Value, json};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy},
    window::{Fullscreen, WindowBuilder},
};
#[cfg(target_os = "macos")]
use tao::{dpi::LogicalPosition, event::StartCause, platform::macos::WindowBuilderExtMacOS};
use tiny_http::Server;
use wry::{NewWindowResponse, WebViewBuilder};

use crate::api::ApiRequest;
use crate::apps::AppStore;
use crate::audio::{AudioFx, FxEvent, FxRequest, FxTransition};
use crate::auth::{Auth, AuthError};
use crate::genres::GenresRequest;
use crate::lyrics::LyricsRequest;
use crate::radio_view::ProbeMessage;
use crate::toast::{Toast, ToastConfig, ToastContent, ToastEvent};
use crate::config::{
    APP_NAME, BUNDLED_CLIENT_ID, CLIENT_ID_VARIABLE, LOOPBACK_ADDRESS, ORIGIN,
};

const WINDOW_SIZE: (f64, f64) = (1180.0, 760.0);
const WINDOW_MIN_SIZE: (f64, f64) = (900.0, 560.0);
/// Place les boutons de fenêtre dans le coin de l'îlot latéral. La seconde valeur n'est pas la marge haute :
/// tao l'ajoute à la hauteur de la barre de titre, dont AppKit garde les boutons à 10 px du bas.
#[cfg(target_os = "macos")]
const TRAFFIC_LIGHT_INSET: (f64, f64) = (24.0, 34.0);
const BACKGROUND_COLOR: (u8, u8, u8, u8) = (13, 15, 17, 255);
const PROBE_FLAG: &str = "--probe-api";
const UI_LOG_LIMIT: usize = 500;
const FRAME_SCRIPT_FILE: &str = "js/frame.js";
const FRAME_SCRIPT: &str = include_str!("../ui/js/frame.js");
const ORIGIN_PLACEHOLDER: &str = "__APP_ORIGIN__";
/// Numérote les pastilles demandées : leur pochette arrive par le réseau, donc dans le désordre.
static TOAST_ORDER: AtomicU64 = AtomicU64::new(0);

enum AppEvent {
    AuthChanged,
    Reply { id: u64, payload: String },
    Drag,
    Zoom,
    Fullscreen(bool),
    RadioFind { id: u64, track_id: String },
    RadioLogin(bool),
    Radio(ProbeMessage),
    Fx(FxEvent),
    Toast(ToastEvent),
    Haptic(haptic::Haptic),
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum IpcMessage {
    Api(ApiRequest),
    Token { id: u64 },
    AuthState { id: u64 },
    Login,
    Logout,
    Idle,
    Drag,
    Zoom,
    Fullscreen { on: bool },
    RadioFind { id: u64, track_id: String },
    RadioLogin { show: bool },
    UsageDisk { id: u64 },
    UsageLive { id: u64 },
    LikedByArtist { id: u64, artist_id: String },
    Log { message: String },
    Fx(FxRequest),
    FxTransition(FxTransition),
    Lyrics(LyricsRequest),
    Genres(GenresRequest),
    Apps { id: u64 },
    AppAdd { id: u64, client_id: String, name: String },
    AppUse { id: u64, client_id: String },
    AppRemove { id: u64, client_id: String },
    ToastConfig(ToastConfig),
    ToastShow { title: String, artist: String, image: Option<String>, #[serde(default)] force: bool },
    ToastClear,
    Haptic { kind: haptic::Haptic },
}

#[derive(Clone)]
struct Bridge {
    auth: Arc<Auth>,
    apps: Arc<AppStore>,
    http: reqwest::blocking::Client,
    proxy: EventLoopProxy<AppEvent>,
    fx: AudioFx,
}

impl Bridge {
    fn send(&self, event: AppEvent) {
        if self.proxy.send_event(event).is_err() {
            eprintln!("[app] boucle d'événements arrêtée");
        }
    }

    fn reply(&self, id: u64, value: Value) {
        self.send(AppEvent::Reply {
            id,
            payload: value.to_string(),
        });
    }

    fn reply_apps(&self, id: u64, result: Result<(), String>) {
        let mut value = self.apps.describe(self.auth.is_logged_in());
        if let Err(error) = result {
            value["error"] = Value::String(error);
        }
        self.reply(id, value);
    }

    fn use_app(&self, client_id: &str) -> Result<(), String> {
        let active = self.apps.select(client_id)?;
        self.auth.use_client(&active)?;
        api::clear_cache();
        api::lift_block();
        liked::forget();
        Ok(())
    }

    fn dispatch(&self, message: IpcMessage) {
        let bridge = self.clone();
        match message {
            IpcMessage::Api(request) => {
                thread::spawn(move || {
                    let response = api::call(&bridge.auth, &bridge.http, &request);
                    let retry = response.retry_after.map_or_else(|| "null".to_string(), |seconds| seconds.to_string());
                    bridge.send(AppEvent::Reply {
                        id: request.id,
                        payload: format!("{{\"status\":{},\"body\":{},\"retryAfter\":{retry}}}", response.status, response.body),
                    });
                });
            }
            IpcMessage::Token { id } => {
                thread::spawn(move || {
                    let value = match bridge.auth.access_token() {
                        Ok(token) => json!({ "token": token }),
                        Err(AuthError::LoggedOut) => json!({ "error": "logged_out" }),
                        Err(AuthError::Failed(error)) => json!({ "error": error }),
                    };
                    bridge.reply(id, value);
                });
            }
            IpcMessage::AuthState { id } => {
                self.reply(id, json!({ "loggedIn": self.auth.is_logged_in() }));
            }
            IpcMessage::Idle => {
                thread::spawn(usage::release_memory);
            }
            IpcMessage::Login => {
                thread::spawn(move || {
                    if let Err(error) = bridge.auth.begin_login() {
                        eprintln!("[auth] {error}");
                    }
                });
            }
            IpcMessage::Logout => {
                thread::spawn(move || {
                    bridge.auth.logout();
                    api::clear_cache();
                    liked::forget();
                    bridge.send(AppEvent::AuthChanged);
                });
            }
            IpcMessage::Lyrics(request) => {
                thread::spawn(move || {
                    let value = lyrics::lookup(&bridge.http, &request);
                    bridge.reply(request.id, value);
                });
            }
            IpcMessage::Genres(request) => {
                thread::spawn(move || {
                    let value = genres::lookup(&bridge.http, &request);
                    bridge.reply(request.id, value);
                });
            }
            IpcMessage::Apps { id } => self.reply_apps(id, Ok(())),
            // Le trousseau peut faire attendre : rien de tout ça sur le fil de l'interface.
            IpcMessage::AppAdd { id, client_id, name } => {
                thread::spawn(move || {
                    let result = bridge.apps.add(&client_id, &name).and_then(|added| bridge.use_app(&added));
                    bridge.reply_apps(id, result);
                });
            }
            IpcMessage::AppUse { id, client_id } => {
                thread::spawn(move || {
                    let result = bridge.use_app(&client_id);
                    bridge.reply_apps(id, result);
                });
            }
            IpcMessage::AppRemove { id, client_id } => {
                thread::spawn(move || {
                    let result = bridge.apps.remove(&client_id).and_then(|()| {
                        bridge.auth.forget_client(&client_id);
                        bridge.auth.use_client(&bridge.apps.active())
                    });
                    bridge.reply_apps(id, result);
                });
            }
            IpcMessage::Drag => self.send(AppEvent::Drag),
            IpcMessage::Zoom => self.send(AppEvent::Zoom),
            IpcMessage::Fullscreen { on } => self.send(AppEvent::Fullscreen(on)),
            IpcMessage::RadioFind { id, track_id } => self.send(AppEvent::RadioFind { id, track_id }),
            IpcMessage::RadioLogin { show } => self.send(AppEvent::RadioLogin(show)),
            IpcMessage::UsageDisk { id } => {
                thread::spawn(move || bridge.reply(id, usage::disk_report()));
            }
            IpcMessage::UsageLive { id } => {
                thread::spawn(move || bridge.reply(id, usage::live_report()));
            }
            IpcMessage::LikedByArtist { id, artist_id } => {
                thread::spawn(move || bridge.reply(id, liked::by_artist(&bridge.auth, &bridge.http, &artist_id)));
            }
            IpcMessage::ToastConfig(config) => self.send(AppEvent::Toast(ToastEvent::Config(config))),
            IpcMessage::ToastClear => self.send(AppEvent::Toast(ToastEvent::Clear)),
            IpcMessage::Haptic { kind } => self.send(AppEvent::Haptic(kind)),
            IpcMessage::ToastShow { title, artist, image, force } => {
                let order = TOAST_ORDER.fetch_add(1, Ordering::SeqCst) + 1;
                thread::spawn(move || {
                    let image = image.and_then(|url| api::fetch_cover(&bridge.http, &url));
                    bridge.send(AppEvent::Toast(ToastEvent::Show(ToastContent { order, title, artist, image, force })));
                });
            }
            IpcMessage::Fx(request) => self.fx.configure(request),
            IpcMessage::FxTransition(request) => self.fx.transition(request),
            IpcMessage::Log { message } => {
                let text: String = message.chars().take(UI_LOG_LIMIT).collect();
                println!("[ui] {text}");
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn build_menu() -> muda::Result<Menu> {
    let menu = Menu::new();
    let app = Submenu::with_items(
        APP_NAME,
        true,
        &[
            &PredefinedMenuItem::hide(Some("Masquer SpotiRust")),
            &PredefinedMenuItem::hide_others(Some("Masquer les autres")),
            &PredefinedMenuItem::show_all(Some("Tout afficher")),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::quit(Some("Quitter SpotiRust")),
        ],
    )?;
    let edit = Submenu::with_items(
        "Édition",
        true,
        &[
            &PredefinedMenuItem::undo(Some("Annuler")),
            &PredefinedMenuItem::redo(Some("Rétablir")),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::cut(Some("Couper")),
            &PredefinedMenuItem::copy(Some("Copier")),
            &PredefinedMenuItem::paste(Some("Coller")),
            &PredefinedMenuItem::select_all(Some("Tout sélectionner")),
        ],
    )?;
    let window = Submenu::with_items(
        "Fenêtre",
        true,
        &[
            &PredefinedMenuItem::minimize(Some("Réduire")),
            &PredefinedMenuItem::fullscreen(Some("Plein écran")),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::close_window(Some("Fermer")),
        ],
    )?;
    menu.append_items(&[&app, &edit, &window])?;
    Ok(menu)
}

fn ensure_radio<'a>(
    radio: &'a mut Option<wry::WebView>,
    window: &tao::window::Window,
    proxy: &EventLoopProxy<AppEvent>,
) -> Option<&'a wry::WebView> {
    if radio.is_none() {
        let proxy = proxy.clone();
        match radio_view::build(window, move |message| {
            // La boucle d'événements arrêtée, l'app se ferme : le message n'a plus de destinataire.
            let _ = proxy.send_event(AppEvent::Radio(message));
        }) {
            Ok(view) => *radio = Some(view),
            Err(error) => eprintln!("[radio] vue web indisponible : {error}"),
        }
    }
    radio.as_ref()
}

fn frame_script() -> String {
    let source = server::ui_source(FRAME_SCRIPT_FILE, FRAME_SCRIPT);
    String::from_utf8_lossy(&source).replace(ORIGIN_PLACEHOLDER, ORIGIN)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let built_in =
        std::env::var(CLIENT_ID_VARIABLE).ok().or_else(|| BUNDLED_CLIENT_ID.map(str::to_string)).unwrap_or_default();
    let apps = Arc::new(AppStore::load(built_in.clone()));
    let auth = Arc::new(Auth::new(built_in, apps.active())?);
    let http = api::new_http_client()?;
    let server = Server::http(LOOPBACK_ADDRESS)
        .map_err(|e| format!("port local indisponible ({LOOPBACK_ADDRESS}) : {e}"))?;

    let event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();
    let fx_proxy = event_loop.create_proxy();
    let fx = AudioFx::spawn(move |event| {
        // La boucle d'événements arrêtée, l'app se ferme : l'événement n'a plus de destinataire.
        let _ = fx_proxy.send_event(AppEvent::Fx(event));
    })?;
    let bridge = Bridge {
        auth: auth.clone(),
        apps,
        http: http.clone(),
        proxy: event_loop.create_proxy(),
        fx,
    };

    let server_bridge = bridge.clone();
    thread::spawn(move || {
        server::serve(server, server_bridge.auth.clone(), || {
            api::clear_cache();
            liked::forget();
            server_bridge.send(AppEvent::AuthChanged)
        })
    });

    if std::env::args().any(|argument| argument == PROBE_FLAG) {
        let probe_bridge = bridge.clone();
        thread::spawn(move || {
            if !probe_bridge.auth.is_logged_in()
                && let Err(error) = probe_bridge.auth.begin_login()
            {
                eprintln!("[auth] {error}");
            }
            probe::run(&probe_bridge.auth, &probe_bridge.http);
            std::process::exit(0);
        });
    }

    let builder = WindowBuilder::new()
        .with_title(APP_NAME)
        .with_inner_size(LogicalSize::new(WINDOW_SIZE.0, WINDOW_SIZE.1))
        .with_min_inner_size(LogicalSize::new(WINDOW_MIN_SIZE.0, WINDOW_MIN_SIZE.1));
    // Sur macOS l'interface s'étend sous la barre de titre ; ailleurs la fenêtre garde sa barre native.
    #[cfg(target_os = "macos")]
    let builder = builder
        .with_titlebar_transparent(true)
        .with_fullsize_content_view(true)
        .with_title_hidden(true)
        .with_traffic_light_inset(LogicalPosition::new(TRAFFIC_LIGHT_INSET.0, TRAFFIC_LIGHT_INSET.1));
    let window = builder.build(&event_loop)?;

    let allowed_prefix = format!("{ORIGIN}/");
    let ipc_bridge = bridge.clone();
    #[cfg(not(target_os = "macos"))]
    let mut web_context = wry::WebContext::new(paths::web_data_dir());
    #[cfg(not(target_os = "macos"))]
    let web_builder = WebViewBuilder::new_with_web_context(&mut web_context);
    #[cfg(target_os = "macos")]
    let web_builder = WebViewBuilder::new();
    let webview = web_builder
        .with_url(&allowed_prefix)
        // L'interface masque ce que cette plateforme ne sait pas encore faire.
        .with_initialization_script_for_main_only(format!("window.__platform = '{}';", std::env::consts::OS), true)
        .with_autoplay(true)
        // Tous les cadres, pas seulement la page : le lecteur du SDK vit dans un cadre à part.
        .with_initialization_script_for_main_only(frame_script(), false)
        .with_background_color(BACKGROUND_COLOR)
        .with_new_window_req_handler(|_url, _features| NewWindowResponse::Deny)
        .with_ipc_handler(move |request| {
            // Seule la page de l'app peut parler à Rust, pas les cadres du SDK.
            if !request.uri().to_string().starts_with(&allowed_prefix) {
                return;
            }
            match serde_json::from_str::<IpcMessage>(request.body()) {
                Ok(message) => ipc_bridge.dispatch(message),
                Err(error) => eprintln!("[ipc] message illisible : {error}"),
            }
        })
        .build(&window)?;

    window.set_title(APP_NAME);

    #[cfg(target_os = "macos")]
    let menu = build_menu()?;
    let radio_proxy = bridge.proxy.clone();
    let mut radio: Option<wry::WebView> = None;
    let mut radio_pending: Option<u64> = None;
    let mut radio_login = false;
    let toast_proxy = bridge.proxy.clone();
    let mut toast = Toast::new(move |event| {
        // La boucle d'événements arrêtée, l'app se ferme : l'événement n'a plus de destinataire.
        let _ = toast_proxy.send_event(AppEvent::Toast(event));
    });
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        let script = match event {
            #[cfg(target_os = "macos")]
            Event::NewEvents(StartCause::Init) => {
                menu.init_for_nsapp();
                return;
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                api::flush();
                *control_flow = ControlFlow::Exit;
                return;
            }
            // AppKit remet les boutons de fenêtre à leur place d'origine quand il refait la barre de titre ;
            // tao ne réapplique le décalage que sur un changement de titre.
            Event::UserEvent(AppEvent::Toast(event)) => {
                toast.handle(event);
                return;
            }
            Event::UserEvent(AppEvent::Fx(FxEvent::Beat(pulse))) => {
                haptic::pulse(pulse);
                return;
            }
            Event::UserEvent(AppEvent::Haptic(kind)) => {
                haptic::play(kind);
                return;
            }
            Event::WindowEvent {
                event: event @ (WindowEvent::Resized(_) | WindowEvent::Focused(_)),
                ..
            } => {
                if let WindowEvent::Focused(focused) = event {
                    toast.set_front(focused);
                }
                window.set_title(APP_NAME);
                if radio_login
                    && let Some(view) = &radio
                    && let Err(error) = view.set_bounds(radio_view::bounds(&window))
                {
                    eprintln!("[radio] {error}");
                }
                return;
            }
            Event::UserEvent(AppEvent::RadioFind { id, track_id }) => {
                let opened = radio_view::is_id(&track_id)
                    .then(|| ensure_radio(&mut radio, &window, &radio_proxy))
                    .flatten()
                    .is_some_and(|view| view.load_url(&radio_view::track_url(&track_id)).is_ok());
                if opened {
                    radio_pending = Some(id);
                    return;
                }
                format!("window.__native.resolve({id},{})", json!({ "error": "view" }))
            }
            Event::UserEvent(AppEvent::RadioLogin(show)) => {
                radio_login = show;
                if let Some(view) = ensure_radio(&mut radio, &window, &radio_proxy) {
                    let result = if show { radio_view::show_login(view, &window) } else { radio_view::park(view) };
                    if let Err(error) = result {
                        eprintln!("[radio] {error}");
                    }
                }
                return;
            }
            Event::UserEvent(AppEvent::Radio(ProbeMessage::RadioStep { step })) => {
                println!("[radio] {}", radio_view::clean_step(&step));
                return;
            }
            Event::UserEvent(AppEvent::Radio(ProbeMessage::RadioResult { playlist, error })) => {
                let Some(id) = radio_pending.take() else { return };
                // La recherche finie, la vue cachée est libérée avec son processus web : elle renaît à la prochaine demande.
                if radio_login {
                    if let Some(view) = &radio
                        && let Err(error) = radio_view::park(view)
                    {
                        eprintln!("[radio] {error}");
                    }
                } else {
                    radio = None;
                }
                let value = match playlist.filter(|playlist| radio_view::is_id(playlist)) {
                    Some(playlist) => json!({ "playlist": playlist }),
                    None => json!({ "error": radio_view::clean_step(error.as_deref().unwrap_or("page")) }),
                };
                println!("[radio] {}", if value.get("playlist").is_some() { "playlist trouvée" } else { "échec" });
                format!("window.__native.resolve({id},{value})")
            }
            Event::UserEvent(AppEvent::Radio(ProbeMessage::RadioSession { logged_in })) => {
                if !radio_login {
                    return;
                }
                if logged_in {
                    radio_login = false;
                    if let Some(view) = &radio
                        && let Err(error) = radio_view::park(view)
                    {
                        eprintln!("[radio] {error}");
                    }
                }
                format!("window.__native.emit('radio_session',{})", json!({ "loggedIn": logged_in }))
            }
            Event::UserEvent(AppEvent::Drag) => {
                if let Err(error) = window.drag_window() {
                    eprintln!("[app] déplacement de la fenêtre impossible : {error}");
                }
                return;
            }
            Event::UserEvent(AppEvent::Zoom) => {
                window.set_maximized(!window.is_maximized());
                return;
            }
            Event::UserEvent(AppEvent::Fullscreen(on)) => {
                window.set_fullscreen(on.then_some(Fullscreen::Borderless(None)));
                return;
            }
            Event::UserEvent(AppEvent::Reply { id, payload }) => {
                format!("window.__native.resolve({id},{payload})")
            }
            Event::UserEvent(AppEvent::Fx(FxEvent::State(state))) => {
                format!("window.__native.emit('fx_state',{})", json!({ "state": state.name() }))
            }
            Event::UserEvent(AppEvent::Fx(FxEvent::Levels(levels))) => {
                format!("window.__native.emit('fx_levels',{})", json!(levels))
            }
            Event::UserEvent(AppEvent::Fx(FxEvent::Tempo(tempo))) => {
                format!("window.__native.emit('fx_tempo',{})", json!({ "bpm": tempo.bpm, "confidence": tempo.confidence }))
            }
            Event::UserEvent(AppEvent::AuthChanged) => {
                window.set_focus();
                let state = json!({ "loggedIn": auth.is_logged_in() });
                format!("window.__native.emit('auth',{state})")
            }
            _ => return,
        };
        if let Err(error) = webview.evaluate_script(&script) {
            eprintln!("[app] script non transmis : {error}");
        }
    });
}
