// En version finale, pas de console derrière la fenêtre ; `cargo run` la garde pour lire le journal.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod api;
mod apps;
mod audio;
#[cfg(target_os = "macos")]
mod capture_access;
mod auth;
mod config;
mod confirm;
#[cfg(any(target_os = "macos", windows))]
mod desk;
#[cfg(windows)]
mod desktop_shortcut;
mod genres;
mod groove;
mod haptic;
#[cfg(target_os = "macos")]
mod media_keys;
mod karaoke_model;
mod listenbrainz;
mod liked;
mod lyrics;
#[cfg(any(target_os = "macos", windows))]
mod mini;
mod mixes;
mod probe;
#[cfg(any(target_os = "macos", windows))]
mod radio_view;
#[cfg(not(any(target_os = "macos", windows)))]
mod linux_devtools;
#[cfg(not(any(target_os = "macos", windows)))]
mod linux_shell;
mod paths;
mod plugins;
mod boutique;
mod profile;
mod sbm;
mod secrets;
mod shelf;
mod store;
#[cfg(target_os = "macos")]
mod usage;
#[cfg(target_os = "macos")]
mod webcache;
#[cfg(windows)]
#[path = "usage_win.rs"]
mod usage;
#[cfg(not(any(target_os = "macos", windows)))]
#[path = "usage_linux.rs"]
mod usage;
mod server;
mod toast;
mod trackpad;
mod update;

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;

#[cfg(target_os = "macos")]
use muda::{Menu, PredefinedMenuItem, Submenu};
use oauth2::reqwest;
use serde::Deserialize;
use serde_json::{Value, json};
#[cfg(any(target_os = "macos", windows))]
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy},
    window::{Fullscreen, WindowBuilder},
};
#[cfg(target_os = "macos")]
use tao::{dpi::LogicalPosition, event::StartCause, platform::macos::WindowBuilderExtMacOS};
use tiny_http::Server;
#[cfg(any(target_os = "macos", windows))]
use wry::{NewWindowResponse, WebViewBuilder};

use crate::api::ApiRequest;
use crate::apps::AppStore;
use crate::audio::{AudioFx, FxEvent, FxRequest, FxTransition, KaraokeState, OFFERED_SOURCE_GAIN};
use crate::auth::{Auth, AuthError};
use crate::genres::GenresRequest;
use crate::lyrics::LyricsRequest;
#[cfg(any(target_os = "macos", windows))]
use crate::radio_view::ProbeMessage;
#[cfg(any(target_os = "macos", windows))]
use crate::toast::Toast;
use crate::toast::{ToastConfig, ToastContent, ToastEvent};
use crate::config::{BUNDLED_CLIENT_ID, CLIENT_ID_VARIABLE, LOOPBACK_ADDRESS, ORIGIN};
#[cfg(any(target_os = "macos", windows))]
use crate::config::APP_NAME;

#[cfg(any(target_os = "macos", windows))]
const WINDOW_SIZE: (f64, f64) = (1180.0, 760.0);
#[cfg(any(target_os = "macos", windows))]
const WINDOW_MIN_SIZE: (f64, f64) = (900.0, 560.0);
/// Place les boutons de fenêtre dans le coin de l'îlot latéral. La seconde valeur n'est pas la marge haute :
/// tao l'ajoute à la hauteur de la barre de titre, dont AppKit garde les boutons à 10 px du bas.
#[cfg(target_os = "macos")]
const TRAFFIC_LIGHT_INSET: (f64, f64) = (24.0, 34.0);
#[cfg(any(target_os = "macos", windows))]
const BACKGROUND_COLOR: (u8, u8, u8, u8) = (13, 15, 17, 255);
/// Les trois premières fonctions coupées sont celles que wry coupe par défaut : les remplacer les ferait revenir.
#[cfg(windows)]
const WEBVIEW2_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,SpareRendererForSitePerProcess,BackForwardCache \
--disable-site-isolation-trials --disable-background-networking";
const PROBE_FLAG: &str = "--probe-api";
const SPIN_WAIT_MAX_SECONDS: f32 = 2.0;
const UI_LOG_LIMIT: usize = 500;
const FRAME_SCRIPT_FILE: &str = "js/frame.js";
const FRAME_SCRIPT: &str = include_str!("../ui/js/frame.js");
const ORIGIN_PLACEHOLDER: &str = "__APP_ORIGIN__";
/// Numérote les pastilles demandées : leur pochette arrive par le réseau, donc dans le désordre.
#[cfg(any(target_os = "macos", windows))]
fn resize_direction(edge: &str) -> Option<tao::window::ResizeDirection> {
    use tao::window::ResizeDirection;
    Some(match edge {
        "n" => ResizeDirection::North,
        "s" => ResizeDirection::South,
        "e" => ResizeDirection::East,
        "w" => ResizeDirection::West,
        "ne" => ResizeDirection::NorthEast,
        "nw" => ResizeDirection::NorthWest,
        "se" => ResizeDirection::SouthEast,
        "sw" => ResizeDirection::SouthWest,
        _ => return None,
    })
}

static TOAST_ORDER: AtomicU64 = AtomicU64::new(0);

// Sous Linux, Chrome garde sa propre fenêtre : les demandes de fenêtre arrivent mais restent sans effet.
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
enum AppEvent {
    AuthChanged,
    Reply { id: u64, payload: String },
    Drag,
    Zoom,
    Minimize,
    Close,
    /// Bord saisi pour redimensionner une fenêtre sans cadre (Windows).
    Resize(String),
    Fullscreen(bool),
    RadioFind { id: u64, track_id: String },
    RadioLogin(bool),
    #[cfg(any(target_os = "macos", windows))]
    Radio(ProbeMessage),
    Fx(FxEvent),
    /// Liste des plugins après un changement (fichier modifié, activation).
    Plugins(Value),
    Toast(ToastEvent),
    Haptic(haptic::Haptic),
    #[cfg(any(target_os = "macos", windows))]
    DeskConfig(desk::DeskConfig),
    #[cfg(any(target_os = "macos", windows))]
    TrayState(desk::TrayState),
    /// Une action venue de la barre des menus ou d'un raccourci global.
    DeskAction(String),
    /// Clic sur l'icône de la barre des menus.
    #[cfg(any(target_os = "macos", windows))]
    DeskPopup(desk::IconRect),
    #[cfg(target_os = "macos")]
    MediaKeys(media_keys::Hold),
    /// WebKit a tué la page (son bloqué par macOS, mémoire) : sans rechargement, la fenêtre resterait vide.
    #[cfg(target_os = "macos")]
    PageLost,
}

/// Laisse au service audio de macOS le temps de répondre avant de recharger une page perdue.
#[cfg(target_os = "macos")]
const PAGE_RELOAD_DELAY: std::time::Duration = std::time::Duration::from_secs(3);
const SPOTIFY_DASHBOARD_URL: &str = "https://developer.spotify.com/dashboard/create";

const EXPORT_SESSION_TITLE: &str = "Exporter ta session Spotify ?";
const EXPORT_SESSION_TEXT: &str = "Le texte copié donne accès à ton compte Spotify : ne le colle que dans SpotiRust sur ton téléphone, et nulle part ailleurs. Si Spotify renouvelle la connexion sur un appareil, l’autre peut devoir se reconnecter.\n\nSi tu n’as rien demandé, annule : un plugin essaie peut-être de prendre ta session.";
const EXPORT_SBM_TITLE: &str = "Exporter ta session Crossfade ?";
const EXPORT_SBM_TEXT: &str = "Le texte exporté donne accès à ton compte Crossfade.\n\nSi tu n’as rien demandé, annule : un plugin essaie peut-être de prendre ta session.";

/// Adresses que la fenêtre et ses cadres peuvent ouvrir : l'app et le lecteur de Spotify.
#[cfg(any(target_os = "macos", windows))]
fn stays_in_app(address: &str) -> bool {
    const PLAYER: &str = "https://sdk.scdn.co/";
    address.starts_with(&format!("{ORIGIN}/")) || address.starts_with(PLAYER) || address == "about:blank" || address == "about:srcdoc"
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum IpcMessage {
    Api(ApiRequest),
    Token { id: u64 },
    AuthState { id: u64 },
    DeviceName { id: u64 },
    Login,
    /// Ouvre la page de création d'app de Spotify : adresse fixe, la page ne peut pas en choisir une autre.
    OpenSpotifyDashboard,
    Logout,
    Idle,
    Drag,
    Zoom,
    Minimize,
    Close,
    Resize { edge: String },
    Fullscreen { on: bool },
    RadioFind { id: u64, track_id: String },
    RadioLogin { show: bool },
    UsageDisk { id: u64 },
    UsageLive { id: u64 },
    LikedByArtist { id: u64, artist_id: String },
    LikedAll { id: u64 },
    LikedRefresh { id: u64 },
    Log { message: String },
    Fx(FxRequest),
    FxTransition(FxTransition),
    FxSource { gain: f32 },
    FxVolume { volume: f32 },
    FxCut,
    PluginsList { id: u64 },
    PluginEnable { id: u64, plugin: String, on: bool },
    PluginParam { plugin: String, index: usize, value: f32 },
    PluginReset { id: u64, plugin: String },
    PluginsFolder,
    PluginOrder { order: Vec<String> },
    PluginOutputs { id: u64, plugin: String },
    PluginClear { plugin: String },
    StoreList { id: u64, #[serde(default)] fresh: bool },
    StoreInstall { id: u64, plugin: String },
    StoreRemove { id: u64, plugin: String },
    StoreGuide,
    StoreAuthor { login: String },
    FxAskAccess,
    FxOpenSettings,
    FxSpin { id: Option<u64>, up: bool, seconds: f32 },
    KaraokeModel { id: u64 },
    AudioOutputs { id: u64 },
    AudioOutputSet { id: u64, uid: String },
    AudioOutputVolume { id: u64 },
    OtherAudio { id: u64 },
    KaraokeDownload,
    StorageClear { id: u64, what: String },
    Lyrics(LyricsRequest),
    Genres(GenresRequest),
    Releases { id: u64, artists: Vec<String>, days: u32 },
    Discover { id: u64, seeds: Vec<String>, known: Vec<String> },
    Apps { id: u64 },
    ApiUsage { id: u64 },
    SessionExport { id: u64 },
    SbmState { id: u64 },
    SbmSetApp { id: u64, client_id: String, secret: Option<String> },
    SbmBackup { id: u64, enabled: bool },
    SbmLogin { id: u64 },
    SbmLogout { id: u64 },
    SbmSearch { id: u64, query: String, limit: u32 },
    SbmExport { id: u64 },
    AppAdd { id: u64, client_id: String, name: String },
    AppUse { id: u64, client_id: String },
    AppRemove { id: u64, client_id: String },
    ToastConfig(ToastConfig),
    ToastShow { title: String, artist: String, image: Option<String>, #[serde(default)] force: bool },
    ToastClear,
    Haptic { kind: haptic::Haptic },
    HapticStatus { id: u64 },
    TrackpadPlay { id: u64, tones: Vec<[f32; 2]>, ms: f32, level: f32 },
    TrackpadFollow { id: u64, plugin: Option<String> },
    UpdateCheck { id: u64 },
    UpdateOpen,
    UpdateDownload { id: u64 },
    UpdateRestart,
    StoreGet { id: u64, key: String },
    StorePut { key: String, value: Value },
    Export { id: u64, name: String, extension: String, content: String },
    #[cfg(any(target_os = "macos", windows))]
    Desk(desk::DeskConfig),
    #[cfg(any(target_os = "macos", windows))]
    Tray(desk::TrayState),
    #[cfg(not(any(target_os = "macos", windows)))]
    Desk(serde::de::IgnoredAny),
    #[cfg(not(any(target_os = "macos", windows)))]
    Tray(serde::de::IgnoredAny),
    #[cfg(target_os = "macos")]
    MediaKeys(media_keys::Hold),
    #[cfg(not(target_os = "macos"))]
    MediaKeys(serde::de::IgnoredAny),
    ListenbrainzState { id: u64 },
    ListenbrainzLink { id: u64, token: String },
    ListenbrainzLogout,
    ListenbrainzSettingsPage,
    ListenbrainzEmailPage,
    ListenbrainzRecommendations { id: u64 },
    ListenbrainzOpenPlaylist { playlist: String },
    ListenbrainzLove { id: u64, tracks: Vec<listenbrainz::Loved>, loved: bool },
    ListenbrainzFeedback { id: u64, tracks: Vec<listenbrainz::Loved>, score: i32 },
    ListenbrainzNowPlaying(listenbrainz::Scrobble),
    ListenbrainzScrobble(listenbrainz::Scrobble),
    ListenbrainzRecent { id: u64, before: u64 },
}

#[cfg(any(target_os = "macos", windows))]
type Proxy = EventLoopProxy<AppEvent>;
#[cfg(not(any(target_os = "macos", windows)))]
type Proxy = linux_shell::Proxy;

#[derive(Clone)]
struct Bridge {
    auth: Arc<Auth>,
    apps: Arc<AppStore>,
    http: reqwest::blocking::Client,
    proxy: Proxy,
    fx: AudioFx,
}

impl Bridge {
    fn send(&self, event: AppEvent) {
        if self.proxy.send_event(event).is_err() {
            eprintln!("[app] boucle d'événements arrêtée");
        }
    }

    fn reply(&self, id: u64, value: Value) {
        self.reply_text(id, value.to_string());
    }

    /// Réponse déjà écrite en JSON : les grosses listes n'ont pas à passer par un arbre `Value`.
    fn reply_text(&self, id: u64, payload: String) {
        self.send(AppEvent::Reply {
            id,
            payload,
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
        api::lift_block();
        // Avant de répondre : la page rechargée ne doit pas lire le cache d'un autre compte.
        profile::identify(&self.auth, &self.http);
        Ok(())
    }

    fn dispatch_text(&self, text: &str) {
        match serde_json::from_str::<IpcMessage>(text) {
            Ok(message) => self.dispatch(message),
            Err(error) => eprintln!("[ipc] message illisible : {error}"),
        }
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
            IpcMessage::DeviceName { id } => {
                self.reply(id, json!({ "name": user_folder_name() }));
            }
            IpcMessage::Idle => {
                thread::spawn(usage::release_memory);
            }
            IpcMessage::OpenSpotifyDashboard => {
                if let Err(error) = paths::open_in_browser(SPOTIFY_DASHBOARD_URL) {
                    eprintln!("[app] tableau de bord Spotify impossible à ouvrir : {error}");
                }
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
                    profile::switch(None);
                    bridge.send(AppEvent::AuthChanged);
                });
            }
            IpcMessage::Lyrics(request) => {
                thread::spawn(move || {
                    let value = lyrics::lookup(&bridge.http, &request);
                    bridge.reply(request.id, value);
                });
            }
            IpcMessage::Releases { id, artists, days } => {
                thread::spawn(move || bridge.reply(id, mixes::releases(&bridge.http, &artists, days)));
            }
            IpcMessage::Discover { id, seeds, known } => {
                thread::spawn(move || bridge.reply(id, mixes::discover(&bridge.http, &seeds, &known)));
            }
            IpcMessage::Genres(request) => {
                thread::spawn(move || {
                    let value = genres::lookup(&bridge.http, &request);
                    bridge.reply(request.id, value);
                });
            }
            IpcMessage::UpdateCheck { id } => {
                thread::spawn(move || {
                    let value = update::check(&bridge.http);
                    bridge.reply(id, value);
                });
            }
            IpcMessage::UpdateOpen => {
                thread::spawn(update::open_page);
            }
            IpcMessage::UpdateDownload { id } => {
                thread::spawn(move || bridge.reply(id, update::download(&bridge.http)));
            }
            IpcMessage::UpdateRestart => {
                update::want_relaunch();
                self.send(AppEvent::Close);
            }
            IpcMessage::StoreGet { id, key } => {
                thread::spawn(move || bridge.reply(id, store::get(&key)));
            }
            IpcMessage::StorePut { key, value } => {
                thread::spawn(move || store::put(&key, &value));
            }
            IpcMessage::Export { id, name, extension, content } => {
                thread::spawn(move || {
                    let value = match store::export(&name, &extension, &content) {
                        Ok(file) => json!({ "file": file }),
                        Err(error) => json!({ "error": error }),
                    };
                    bridge.reply(id, value);
                });
            }
            #[cfg(any(target_os = "macos", windows))]
            IpcMessage::Desk(config) => self.send(AppEvent::DeskConfig(config)),
            #[cfg(any(target_os = "macos", windows))]
            IpcMessage::Tray(state) => self.send(AppEvent::TrayState(state)),
            #[cfg(not(any(target_os = "macos", windows)))]
            IpcMessage::Desk(_) | IpcMessage::Tray(_) => {}
            #[cfg(target_os = "macos")]
            IpcMessage::MediaKeys(hold) => self.send(AppEvent::MediaKeys(hold)),
            #[cfg(not(target_os = "macos"))]
            IpcMessage::MediaKeys(_) => {}
            IpcMessage::ListenbrainzState { id } => {
                thread::spawn(move || bridge.reply(id, listenbrainz::state()));
            }
            IpcMessage::ListenbrainzLink { id, token } => {
                thread::spawn(move || bridge.reply(id, listenbrainz::link(&bridge.http, &token)));
            }
            IpcMessage::ListenbrainzLogout => {
                thread::spawn(listenbrainz::logout);
            }
            IpcMessage::ListenbrainzSettingsPage => {
                thread::spawn(listenbrainz::open_settings_page);
            }
            IpcMessage::ListenbrainzEmailPage => {
                thread::spawn(listenbrainz::open_email_page);
            }
            IpcMessage::ListenbrainzRecommendations { id } => {
                thread::spawn(move || bridge.reply(id, listenbrainz::recommendations(&bridge.http)));
            }
            IpcMessage::ListenbrainzOpenPlaylist { playlist } => {
                thread::spawn(move || listenbrainz::open_playlist(&playlist));
            }
            IpcMessage::ListenbrainzLove { id, tracks, loved } => {
                thread::spawn(move || bridge.reply(id, listenbrainz::love(&bridge.http, tracks, loved)));
            }
            IpcMessage::ListenbrainzFeedback { id, tracks, score } => {
                thread::spawn(move || bridge.reply(id, listenbrainz::feedback(&bridge.http, tracks, score)));
            }
            IpcMessage::ListenbrainzNowPlaying(track) => {
                thread::spawn(move || listenbrainz::now_playing(&bridge.http, &track));
            }
            IpcMessage::ListenbrainzScrobble(track) => {
                thread::spawn(move || listenbrainz::scrobble(&bridge.http, track));
            }
            IpcMessage::ListenbrainzRecent { id, before } => {
                thread::spawn(move || bridge.reply(id, listenbrainz::recent(&bridge.http, before)));
            }
            IpcMessage::Apps { id } => self.reply_apps(id, Ok(())),
            IpcMessage::ApiUsage { id } => self.reply(id, api::usage()),
            IpcMessage::SessionExport { id } => {
                thread::spawn(move || {
                    let value = if !confirm::ask(EXPORT_SESSION_TITLE, EXPORT_SESSION_TEXT, "Copier") {
                        json!({ "cancelled": true })
                    } else {
                        match bridge.auth.export() {
                            // Format attendu par l'app iPhone pour une session Spotify collée.
                            Some((client_id, access, refresh, expires_at)) => json!({
                                "spotify": { "accessToken": access, "refreshToken": refresh, "expiresAt": expires_at, "clientId": client_id },
                            }),
                            None => json!({ "error": "Aucune session à exporter : connecte-toi d’abord." }),
                        }
                    };
                    bridge.reply(id, value);
                });
            }
            // Crossfade passe par le trousseau et le réseau : jamais sur le fil de l'interface.
            IpcMessage::SbmState { id } => {
                let bridge = self.clone();
                thread::spawn(move || bridge.reply(id, sbm::state()));
            }
            IpcMessage::SbmSetApp { id, client_id, secret } => {
                let bridge = self.clone();
                thread::spawn(move || bridge.reply(id, sbm::set_app(&client_id, secret.as_deref()).unwrap_or_else(|error| json!({ "error": error }))));
            }
            IpcMessage::SbmBackup { id, enabled } => {
                let bridge = self.clone();
                thread::spawn(move || bridge.reply(id, sbm::set_backup(enabled).unwrap_or_else(|error| json!({ "error": error }))));
            }
            IpcMessage::SbmLogin { id } => {
                let bridge = self.clone();
                thread::spawn(move || bridge.reply(id, sbm::begin_login().map_or_else(|error| json!({ "error": error }), |()| json!({ "ok": true }))));
            }
            IpcMessage::SbmLogout { id } => {
                let bridge = self.clone();
                thread::spawn(move || {
                    sbm::logout();
                    bridge.reply(id, sbm::state());
                });
            }
            IpcMessage::SbmSearch { id, query, limit } => {
                let bridge = self.clone();
                thread::spawn(move || bridge.reply(id, sbm::search(&query, limit)));
            }
            IpcMessage::SbmExport { id } => {
                let bridge = self.clone();
                thread::spawn(move || {
                    let allowed = confirm::ask(EXPORT_SBM_TITLE, EXPORT_SBM_TEXT, "Exporter");
                    bridge.reply(id, if allowed { sbm::export() } else { json!({ "error": "Export annulé" }) });
                });
            }
            // Le trousseau peut faire attendre : rien de tout ça sur le fil de l'interface.
            IpcMessage::AppAdd { id, client_id, name } => {
                thread::spawn(move || {
                    let result = apps::normalize_id(&client_id)
                        .and_then(|checked| auth::check_client_id(&bridge.http, &checked))
                        .and_then(|()| bridge.apps.add(&client_id, &name))
                        .and_then(|added| bridge.use_app(&added));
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
            IpcMessage::Minimize => self.send(AppEvent::Minimize),
            IpcMessage::Close => self.send(AppEvent::Close),
            IpcMessage::Resize { edge } => self.send(AppEvent::Resize(edge)),
            IpcMessage::Fullscreen { on } => self.send(AppEvent::Fullscreen(on)),
            IpcMessage::RadioFind { id, track_id } => self.send(AppEvent::RadioFind { id, track_id }),
            IpcMessage::RadioLogin { show } => self.send(AppEvent::RadioLogin(show)),
            IpcMessage::UsageDisk { id } => {
                thread::spawn(move || bridge.reply(id, usage::disk_report()));
            }
            IpcMessage::UsageLive { id } => {
                thread::spawn(move || bridge.reply(id, usage::live_report()));
            }
            IpcMessage::LikedAll { id } => {
                thread::spawn(move || bridge.reply_text(id, liked::all(&bridge.auth, &bridge.http)));
            }
            IpcMessage::LikedRefresh { id } => {
                thread::spawn(move || bridge.reply(id, liked::refresh_recent(&bridge.auth, &bridge.http)));
            }
            IpcMessage::LikedByArtist { id, artist_id } => {
                thread::spawn(move || bridge.reply_text(id, liked::by_artist(&bridge.auth, &bridge.http, &artist_id)));
            }
            IpcMessage::ToastConfig(config) => self.send(AppEvent::Toast(ToastEvent::Config(config))),
            IpcMessage::ToastClear => self.send(AppEvent::Toast(ToastEvent::Clear)),
            IpcMessage::Haptic { kind } => self.send(AppEvent::Haptic(kind)),
            // La recherche des trackpads lit le registre du système : jamais sur le fil de l'interface.
            IpcMessage::TrackpadPlay { id, tones, ms, level } => {
                thread::spawn(move || bridge.reply(id, json!(trackpad::play(&tones, ms, level))));
            }
            IpcMessage::TrackpadFollow { id, plugin } => {
                thread::spawn(move || bridge.reply(id, json!(trackpad::follow(plugin))));
            }
            IpcMessage::HapticStatus { id } => {
                thread::spawn(move || bridge.reply(id, json!({ "trackpad": haptic::available() })));
            }
            IpcMessage::ToastShow { title, artist, image, force } => {
                let order = TOAST_ORDER.fetch_add(1, Ordering::SeqCst) + 1;
                thread::spawn(move || {
                    let image = image.and_then(|url| api::fetch_cover(&bridge.http, &url));
                    bridge.send(AppEvent::Toast(ToastEvent::Show(ToastContent { order, title, artist, image, force })));
                });
            }
            IpcMessage::Fx(request) => self.fx.configure(request),
            IpcMessage::FxTransition(request) => self.fx.transition(request),
            IpcMessage::FxSource { gain } => self.fx.source_gain(gain),
            IpcMessage::FxVolume { volume } => self.fx.volume(volume),
            IpcMessage::FxCut => self.fx.cut(),
            IpcMessage::PluginsList { id } => bridge.reply(id, plugins::list()),
            IpcMessage::PluginEnable { id, plugin, on } => bridge.reply(id, json!(plugins::set_enabled(&plugin, on))),
            IpcMessage::PluginParam { plugin, index, value } => {
                plugins::set_param(&plugin, index, value);
            }
            IpcMessage::PluginReset { id, plugin } => bridge.reply(id, json!(plugins::reset(&plugin))),
            IpcMessage::PluginOrder { order } => plugins::set_order(&order),
            IpcMessage::PluginOutputs { id, plugin } => bridge.reply(id, plugins::outputs(&plugin)),
            IpcMessage::PluginClear { plugin } => {
                plugins::clear(&plugin);
            }
            IpcMessage::StoreList { id, fresh } => {
                thread::spawn(move || bridge.reply(id, boutique::list(&bridge.http, fresh)));
            }
            IpcMessage::StoreInstall { id, plugin } => {
                thread::spawn(move || {
                    let result = boutique::install(&bridge.http, &plugin);
                    if let Err(error) = &result {
                        eprintln!("[boutique] {plugin} non installé : {error}");
                    }
                    bridge.reply(id, result.map_or_else(|error| json!({ "error": error }), |version| json!({ "version": version })));
                });
            }
            IpcMessage::StoreRemove { id, plugin } => {
                bridge.reply(id, boutique::remove(&plugin).map_or_else(|error| json!({ "error": error }), |()| json!({ "ok": true })));
            }
            IpcMessage::StoreGuide => {
                thread::spawn(boutique::open_guide);
            }
            IpcMessage::StoreAuthor { login } => {
                thread::spawn(move || boutique::open_author(&login));
            }
            IpcMessage::PluginsFolder => {
                if let Some(folder) = plugins::folder() {
                    let _ = std::fs::create_dir_all(&folder);
                    if let Err(error) = paths::open_in_browser(&folder.display().to_string()) {
                        eprintln!("[plugins] dossier non ouvert : {error}");
                    }
                }
            }
            IpcMessage::FxAskAccess => self.fx.ask_access(),
            IpcMessage::FxOpenSettings => {
                #[cfg(target_os = "macos")]
                capture_access::open_settings();
            }
            IpcMessage::FxSpin { id, up, seconds } => {
                self.fx.spin(up, seconds);
                // La page en arrière-plan voit ses minuteries ralenties : c'est d'ici qu'on lui dit quand le freinage est fini.
                if let Some(id) = id {
                    let wait = std::time::Duration::from_secs_f32(if seconds.is_finite() { seconds.clamp(0.0, SPIN_WAIT_MAX_SECONDS) } else { 0.0 });
                    thread::spawn(move || {
                        thread::sleep(wait);
                        bridge.reply(id, json!(true));
                    });
                }
            }
            IpcMessage::KaraokeModel { id } => bridge.reply(id, karaoke_json(self.fx.karaoke_state())),
            // Lus hors du fil principal : l'interface les relit toutes les secondes ou deux.
            IpcMessage::AudioOutputs { id } => {
                thread::spawn(move || bridge.reply(id, audio_outputs()));
            }
            IpcMessage::AudioOutputSet { id, uid } => bridge.reply(id, json!(set_audio_output(&uid))),
            IpcMessage::AudioOutputVolume { id } => {
                thread::spawn(move || bridge.reply(id, json!(output_volume())));
            }
            IpcMessage::OtherAudio { id } => {
                thread::spawn(move || bridge.reply(id, other_audio()));
            }
            IpcMessage::KaraokeDownload => self.fx.download_karaoke(),
            IpcMessage::StorageClear { id, what } => match what.as_str() {
                "responses" => {
                    api::clear_responses();
                    liked::forget();
                    bridge.reply(id, json!(true));
                }
                "model" => {
                    self.fx.delete_karaoke();
                    bridge.reply(id, json!(true));
                }
                #[cfg(target_os = "macos")]
                "cache" => {
                    let done = bridge.clone();
                    if !webcache::clear(move || done.reply(id, json!(true))) {
                        bridge.reply(id, json!(false));
                    }
                }
                _ => bridge.reply(id, json!(false)),
            },
            IpcMessage::Log { message } => {
                let text: String = message.chars().take(UI_LOG_LIMIT).collect();
                println!("[ui] {text}");
            }
        }
    }
}

#[cfg(any(target_os = "macos", windows))]
fn audio_outputs() -> Value {
    match audiofx::outputs::output_devices() {
        Ok(devices) => Value::Array(
            devices.into_iter().map(|device| json!({ "uid": device.uid, "name": device.name, "kind": device.kind.name(), "current": device.current })).collect(),
        ),
        Err(error) => {
            eprintln!("[sorties] liste illisible : {error}");
            Value::Array(Vec::new())
        }
    }
}

#[cfg(any(target_os = "macos", windows))]
fn set_audio_output(uid: &str) -> bool {
    audiofx::outputs::set_default_output(uid).map_err(|error| eprintln!("[sorties] changement refusé : {error}")).is_ok()
}

/// Volume système de la sortie choisie, 0 si elle est coupée ; `null` si elle n'en a pas (HDMI, AirPlay…).
#[cfg(any(target_os = "macos", windows))]
fn output_volume() -> Option<f32> {
    audiofx::outputs::output_volume()
}

// Ailleurs, la sortie se choisit dans le système : la liste vide masque le bloc.
#[cfg(not(any(target_os = "macos", windows)))]
fn audio_outputs() -> Value {
    Value::Array(Vec::new())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn set_audio_output(_uid: &str) -> bool {
    false
}

#[cfg(not(any(target_os = "macos", windows)))]
fn output_volume() -> Option<f32> {
    None
}

/// Autres apps qui jouent du son : `null` quand le système ne sait pas le dire.
#[cfg(any(target_os = "macos", windows))]
fn other_audio() -> Value {
    json!(audiofx::other_audio_playing(std::process::id() as i32))
}

#[cfg(not(any(target_os = "macos", windows)))]
fn other_audio() -> Value {
    Value::Null
}

/// Ce que Rust a à dire à la page : la réponse à une demande, ou un événement.
enum Native {
    Resolve(u64, String),
    Emit(&'static str, String),
}

impl Native {
    #[cfg(any(target_os = "macos", windows))]
    fn script(&self) -> String {
        match self {
            Self::Resolve(id, payload) => format!("window.__native.resolve({id},{payload})"),
            Self::Emit(name, payload) => format!("window.__native.emit('{name}',{payload})"),
        }
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    fn json(&self) -> String {
        match self {
            Self::Resolve(id, payload) => format!("{{\"r\":{id},\"p\":{payload}}}"),
            Self::Emit(name, payload) => format!("{{\"e\":\"{name}\",\"p\":{payload}}}"),
        }
    }
}

fn native_message(event: AppEvent, auth: &Auth) -> Option<Native> {
    Some(match event {
        AppEvent::Reply { id, payload } => Native::Resolve(id, payload),
        AppEvent::Fx(FxEvent::State(state)) => {
            Native::Emit("fx_state", json!({ "state": state.name(), "sourceGain": OFFERED_SOURCE_GAIN }).to_string())
        }
        AppEvent::Fx(FxEvent::Levels(levels)) => Native::Emit("fx_levels", json!(levels).to_string()),
        AppEvent::Fx(FxEvent::Tempo(tempo)) => {
            Native::Emit("fx_tempo", json!({ "bpm": tempo.bpm, "confidence": tempo.confidence }).to_string())
        }
        AppEvent::Fx(FxEvent::SourceTrip) => Native::Emit("fx_source_trip", "{}".to_string()),
        AppEvent::Fx(FxEvent::PluginFailed(id, reason)) => {
            plugins::mark_failed(&id, &reason);
            Native::Emit("plugin_failed", json!({ "id": id, "reason": reason }).to_string())
        }
        AppEvent::Plugins(list) => Native::Emit("plugins", list.to_string()),
        AppEvent::Fx(FxEvent::Karaoke(state)) => Native::Emit("fx_karaoke", karaoke_json(state).to_string()),
        AppEvent::AuthChanged => Native::Emit("auth", json!({ "loggedIn": auth.is_logged_in() }).to_string()),
        AppEvent::DeskAction(action) => Native::Emit("desk", json!({ "action": action }).to_string()),
        _ => return None,
    })
}

fn karaoke_json(state: KaraokeState) -> Value {
    json!({ "state": state.name(), "progress": state.progress(), "latency": state.latency_ms() })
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

#[cfg(any(target_os = "macos", windows))]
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

/// Nom du dossier utilisateur (C:\Users\<nom>, /Users/<nom>) : l'ordinateur apparaît sous ce nom sur les autres appareils.
fn user_folder_name() -> Option<String> {
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME");
    let home = std::path::PathBuf::from(home?);
    home.file_name().map(|name| name.to_string_lossy().into_owned()).filter(|name| !name.is_empty())
}

#[cfg(windows)]
const SHOW_WINDOW_PATH: &str = "/show-window";
#[cfg(windows)]
const SHOW_WINDOW_HEADER: &str = "X-SpotiRust-Show";

#[cfg(windows)]
fn wake_running_instance(http: &reqwest::blocking::Client) -> bool {
    http.post(format!("{ORIGIN}{SHOW_WINDOW_PATH}"))
        .header(SHOW_WINDOW_HEADER, "1")
        .timeout(std::time::Duration::from_secs(2))
        .send()
        .is_ok_and(|response| response.status().as_u16() == 204)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(all(windows, not(debug_assertions)))]
    paths::log_to_file();
    let built_in =
        std::env::var(CLIENT_ID_VARIABLE).ok().or_else(|| BUNDLED_CLIENT_ID.map(str::to_string)).unwrap_or_default();
    let apps = Arc::new(AppStore::load(built_in.clone()));
    let auth = Arc::new(Auth::new(built_in, apps.active())?);
    let http = api::new_http_client()?;
    let server = match Server::http(LOOPBACK_ADDRESS) {
        Ok(server) => server,
        Err(error) => {
            // Port pris : SpotiRust tourne sans doute déjà, caché dans la zone de notification. On le fait revenir.
            #[cfg(windows)]
            if wake_running_instance(&http) {
                return Ok(());
            }
            return Err(format!("port local indisponible ({LOOPBACK_ADDRESS}) : {error}").into());
        }
    };

    #[cfg(any(target_os = "macos", windows))]
    let event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();
    #[cfg(any(target_os = "macos", windows))]
    let proxy = event_loop.create_proxy();
    #[cfg(not(any(target_os = "macos", windows)))]
    let (proxy, inbox) = linux_shell::channel();
    let fx_proxy = proxy.clone();
    let fx = AudioFx::spawn(move |event| {
        // La boucle d'événements arrêtée, l'app se ferme : l'événement n'a plus de destinataire.
        let _ = fx_proxy.send_event(AppEvent::Fx(event));
    })?;
    let plugins_proxy = proxy.clone();
    let plugins_fx = fx.clone();
    plugins::start(move |list, specs| {
        plugins_fx.plugins(specs);
        let _ = plugins_proxy.send_event(AppEvent::Plugins(list));
    });
    let bridge = Bridge {
        auth: auth.clone(),
        apps,
        http: http.clone(),
        proxy: proxy.clone(),
        fx,
    };

    {
        let http = http.clone();
        thread::spawn(move || boutique::report_existing(&http));
    }

    // Le dernier compte connu sert dès l'ouverture ; Spotify confirme ensuite que c'est bien lui.
    {
        let (auth, http) = (auth.clone(), http.clone());
        thread::spawn(move || {
            if auth.is_logged_in() {
                profile::identify(&auth, &http);
            }
        });
    }

    #[cfg(target_os = "macos")]
    let route = |request: tiny_http::Request, _: &oauth2::url::Url| Some(request);
    #[cfg(windows)]
    let route = {
        let proxy = bridge.proxy.clone();
        move |request: tiny_http::Request, url: &oauth2::url::Url| {
            if url.path() != SHOW_WINDOW_PATH {
                return Some(request);
            }
            // L'en-tête maison force une requête préalable que le navigateur refuse : une page web ne peut pas l'envoyer.
            let allowed = *request.method() == tiny_http::Method::Post
                && request.headers().iter().any(|h| h.field.equiv(SHOW_WINDOW_HEADER) && h.value.as_str() == "1");
            if allowed {
                let _ = proxy.send_event(AppEvent::DeskAction(desk::SHOW.to_string()));
            }
            let _ = request.respond(tiny_http::Response::empty(if allowed { 204 } else { 404 }));
            None
        }
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let hub = linux_shell::Hub::new()?;
    #[cfg(not(any(target_os = "macos", windows)))]
    let route = {
        let hub = hub.clone();
        let bridge = bridge.clone();
        move |request: tiny_http::Request, url: &oauth2::url::Url| hub.route(request, url, &|text| bridge.dispatch_text(text))
    };
    let server_bridge = bridge.clone();
    thread::spawn(move || {
        server::serve(server, server_bridge.auth.clone(), || {
            profile::identify(&server_bridge.auth, &server_bridge.http);
            server_bridge.send(AppEvent::AuthChanged)
        }, route)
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

    #[cfg(not(any(target_os = "macos", windows)))]
    return linux_shell::run(inbox, hub, proxy, auth);
    #[cfg(any(target_os = "macos", windows))]
    run_window(event_loop, bridge, auth)
}

#[cfg(any(target_os = "macos", windows))]
fn run_window(event_loop: tao::event_loop::EventLoop<AppEvent>, bridge: Bridge, auth: Arc<Auth>) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(windows)]
    desktop_shortcut::spawn();
    let builder = WindowBuilder::new()
        .with_title(APP_NAME)
        .with_inner_size(LogicalSize::new(WINDOW_SIZE.0, WINDOW_SIZE.1))
        .with_min_inner_size(LogicalSize::new(WINDOW_MIN_SIZE.0, WINDOW_MIN_SIZE.1));
    // Sur macOS l'interface s'étend sous la barre de titre. Sur Windows la fenêtre perd son cadre : l'interface dessine
    // sa propre barre, avec les boutons de fenêtre à gauche comme sur Mac.
    #[cfg(target_os = "macos")]
    let builder = builder
        .with_titlebar_transparent(true)
        .with_fullsize_content_view(true)
        .with_title_hidden(true)
        .with_traffic_light_inset(LogicalPosition::new(TRAFFIC_LIGHT_INSET.0, TRAFFIC_LIGHT_INSET.1));
    #[cfg(windows)]
    let builder = {
        use tao::platform::windows::{IconExtWindows, WindowBuilderExtWindows};
        let icon = || tao::window::Icon::from_resource(1, None).ok();
        builder.with_window_icon(icon()).with_taskbar_icon(icon()).with_decorations(false).with_undecorated_shadow(true)
    };
    let window = builder.build(&event_loop)?;

    let allowed_prefix = format!("{ORIGIN}/");
    let ipc_bridge = bridge.clone();
    #[cfg(not(target_os = "macos"))]
    let mut web_context = wry::WebContext::new(paths::web_data_dir());
    #[cfg(not(target_os = "macos"))]
    let web_builder = WebViewBuilder::new_with_web_context(&mut web_context);
    // WebView2 garde par défaut un processus de rendu à part pour le cadre du SDK (isolation des sites) et un autre
    // en réserve : environ 150 Mo pour une page qui ne charge que l'app et le lecteur Spotify.
    #[cfg(windows)]
    let web_builder = {
        use wry::WebViewBuilderExtWindows;
        web_builder.with_additional_browser_args(WEBVIEW2_ARGS)
    };
    #[cfg(target_os = "macos")]
    let web_builder = {
        use wry::WebViewBuilderExtDarwin;
        let lost_proxy = bridge.proxy.clone();
        WebViewBuilder::new().with_on_web_content_process_terminate_handler(move || {
            eprintln!("[app] page perdue, rechargement dans {} s", PAGE_RELOAD_DELAY.as_secs());
            let proxy = lost_proxy.clone();
            std::thread::spawn(move || {
                std::thread::sleep(PAGE_RELOAD_DELAY);
                let _ = proxy.send_event(AppEvent::PageLost);
            });
        })
    };
    let webview = web_builder
        .with_url(&allowed_prefix)
        // L'interface masque ce que cette plateforme ne sait pas encore faire.
        .with_initialization_script_for_main_only(format!("window.__platform = '{}';", std::env::consts::OS), true)
        .with_autoplay(true)
        // Fenêtre cachée ou recouverte, la page reçoit toujours les touches média : WebKit ne doit pas la ralentir.
        .with_background_throttling(wry::BackgroundThrottlingPolicy::Disabled)
        // Tous les cadres, pas seulement la page : le lecteur du SDK vit dans un cadre à part.
        .with_initialization_script_for_main_only(frame_script(), false)
        .with_background_color(BACKGROUND_COLOR)
        .with_new_window_req_handler(|_url, _features| NewWindowResponse::Deny)
        // La fenêtre ne quitte jamais l'app : un script ne peut ni l'emmener ailleurs, ni sortir des données par une adresse.
        .with_navigation_handler(|address| stays_in_app(&address))
        .with_ipc_handler(move |request| {
            // Seule la page de l'app peut parler à Rust, pas les cadres du SDK.
            if !request.uri().to_string().starts_with(&allowed_prefix) {
                return;
            }
            ipc_bridge.dispatch_text(request.body());
        })
        .build(&window)?;

    window.set_title(APP_NAME);

    #[cfg(target_os = "macos")]
    let menu = build_menu()?;
    let radio_proxy = bridge.proxy.clone();
    let mut radio: Option<wry::WebView> = None;
    let mut radio_pending: Option<u64> = None;
    let mut radio_login = false;
    #[cfg(any(target_os = "macos", windows))]
    let mut desk = desk::Desk::new();
    #[cfg(any(target_os = "macos", windows))]
    {
        let desk_proxy = std::sync::Mutex::new(bridge.proxy.clone());
        desk::listen(std::sync::Arc::new(move |signal: desk::DeskSignal| {
            let proxy = desk_proxy.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let event = match signal {
                desk::DeskSignal::Action(action) => AppEvent::DeskAction(action),
                desk::DeskSignal::Popup(rect) => AppEvent::DeskPopup(rect),
            };
            // La boucle d'événements arrêtée, l'app se ferme : l'action n'a plus de destinataire.
            let _ = proxy.send_event(event);
        }));
    }
    let toast_proxy = bridge.proxy.clone();
    let mut toast = Toast::new(move |event| {
        // La boucle d'événements arrêtée, l'app se ferme : l'événement n'a plus de destinataire.
        let _ = toast_proxy.send_event(AppEvent::Toast(event));
    });
    #[cfg(any(target_os = "macos", windows))]
    let mut mini: Option<mini::Mini> = None;
    #[cfg(any(target_os = "macos", windows))]
    let mut tray_state: Option<String> = None;
    let mini_url = format!("{ORIGIN}/mini.html");
    #[cfg(windows)]
    let mut memory_level = wry::MemoryUsageLevel::Normal;
    let mini_proxy = bridge.proxy.clone();
    #[cfg(target_os = "macos")]
    let mut media_keys = media_keys::MediaKeys::new();
    #[cfg(target_os = "macos")]
    let _awake = media_keys::stay_responsive();
    #[cfg(target_os = "macos")]
    let keys_proxy = bridge.proxy.clone();
    event_loop.run(move |event, target, control_flow| {
        *control_flow = ControlFlow::Wait;
        #[cfg(any(target_os = "macos", windows))]
        if let Event::WindowEvent { window_id, event: window_event, .. } = &event
            && let Some(popup) = mini.as_mut().filter(|popup| popup.is(*window_id))
        {
            // Le mini-lecteur se referme dès qu'on clique ailleurs, comme un menu.
            if matches!(window_event, WindowEvent::Focused(false)) {
                popup.hide();
            }
            return;
        }
        let script = match event {
            // Une mise à jour téléchargée s'installe une fois l'app fermée, quelle que soit la façon de quitter.
            Event::LoopDestroyed => {
                update::apply_pending();
                return;
            }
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
                // La croix cache la fenêtre et la musique continue : sur macOS l'app reste dans le Dock (⌘Q pour quitter),
                // sous Windows elle passe dans la zone de notification (clic droit sur l'icône, Quitter).
                #[cfg(target_os = "macos")]
                {
                    window.set_visible(false);
                    return;
                }
                #[cfg(windows)]
                if desk.hold() {
                    window.set_visible(false);
                    return;
                }
                #[cfg(not(target_os = "macos"))]
                {
                    *control_flow = ControlFlow::Exit;
                    return;
                }
            }
            // Clic sur l'icône du Dock alors que la fenêtre est cachée.
            #[cfg(target_os = "macos")]
            Event::Reopen { has_visible_windows: false, .. } => {
                window.set_visible(true);
                window.set_focus();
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
            #[cfg(any(target_os = "macos", windows))]
            Event::UserEvent(AppEvent::DeskConfig(config)) => {
                desk.configure(config);
                return;
            }
            #[cfg(any(target_os = "macos", windows))]
            Event::UserEvent(AppEvent::TrayState(state)) => {
                desk.update(&state);
                tray_state = serde_json::to_string(&state).ok();
                if let (Some(popup), Some(state)) = (&mini, &tray_state) {
                    popup.push(state);
                }
                return;
            }
            #[cfg(any(target_os = "macos", windows))]
            Event::UserEvent(AppEvent::DeskPopup(rect)) => {
                if mini.is_none() {
                    match mini::Mini::new(target, &mini_url, mini_proxy.clone(), AppEvent::DeskAction) {
                        Ok(popup) => mini = Some(popup),
                        Err(error) => eprintln!("[mini] fenêtre impossible : {error}"),
                    }
                }
                if let Some(popup) = mini.as_mut() {
                    popup.toggle(rect, tray_state.as_deref());
                }
                return;
            }
            Event::UserEvent(AppEvent::DeskAction(action)) => {
                #[cfg(any(target_os = "macos", windows))]
                {
                    if action == "mini-ready" {
                        if let (Some(popup), Some(state)) = (&mini, &tray_state) {
                            popup.push(state);
                        }
                        return;
                    }
                    if action == "mini-close" || action == desk::SHOW {
                        if let Some(popup) = mini.as_mut() {
                            popup.hide();
                        }
                    }
                    if action == "mini-close" {
                        return;
                    }
                    if action == desk::SHOW {
                        #[cfg(windows)]
                        desk.release();
                        window.set_visible(true);
                        window.set_minimized(false);
                        window.set_focus();
                        return;
                    }
                    if action == desk::QUIT {
                        api::flush();
                        *control_flow = ControlFlow::Exit;
                        return;
                    }
                }
                format!("window.__native.emit('desk',{})", json!({ "action": action }))
            }
            #[cfg(target_os = "macos")]
            Event::UserEvent(AppEvent::MediaKeys(hold)) => {
                let proxy = keys_proxy.clone();
                media_keys.apply(&hold, move |action| {
                    let _ = proxy.send_event(AppEvent::DeskAction(action.to_string()));
                });
                return;
            }
            #[cfg(target_os = "macos")]
            Event::UserEvent(AppEvent::PageLost) => {
                if let Err(error) = webview.reload() {
                    eprintln!("[app] rechargement impossible : {error}");
                }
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
                #[cfg(windows)]
                {
                    use wry::{MemoryUsageLevel, WebViewExtWindows};
                    // Réduite, la fenêtre n'a rien à afficher : WebView2 peut rendre ses caches au système.
                    let level = if window.is_minimized() { MemoryUsageLevel::Low } else { MemoryUsageLevel::Normal };
                    if level != memory_level {
                        memory_level = level;
                        if let Err(error) = webview.set_memory_usage_level(level) {
                            eprintln!("[webview] niveau mémoire : {error}");
                        }
                    }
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
            Event::UserEvent(AppEvent::Minimize) => {
                window.set_minimized(true);
                return;
            }
            Event::UserEvent(AppEvent::Close) => {
                api::flush();
                *control_flow = ControlFlow::Exit;
                return;
            }
            Event::UserEvent(AppEvent::Resize(edge)) => {
                if let Some(direction) = resize_direction(&edge)
                    && let Err(error) = window.drag_resize_window(direction)
                {
                    eprintln!("[app] redimensionnement impossible : {error}");
                }
                return;
            }
            Event::UserEvent(AppEvent::Fullscreen(on)) => {
                window.set_fullscreen(on.then_some(Fullscreen::Borderless(None)));
                return;
            }
            Event::UserEvent(AppEvent::AuthChanged) => {
                window.set_focus();
                native_message(AppEvent::AuthChanged, &auth).map_or_else(String::new, |message| message.script())
            }
            Event::UserEvent(other) => match native_message(other, &auth) {
                Some(message) => message.script(),
                None => return,
            },
            _ => return,
        };
        if let Err(error) = webview.evaluate_script(&script) {
            eprintln!("[app] script non transmis : {error}");
        }
    });
}
