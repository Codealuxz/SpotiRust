//! Vue web cachée du lecteur web Spotify : elle seule sait créer la radio d'un titre.
//! L'utilisateur s'y connecte lui-même ; l'app n'y lit ni identifiant ni jeton, seulement l'adresse de la playlist obtenue.

use serde::Deserialize;
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::window::Window;
use wry::{NewWindowResponse, Rect, WebView, WebViewBuilder};

const PROBE_SCRIPT: &str = include_str!("radio_probe.js");
const PLAYER_ORIGIN: &str = "https://open.spotify.com/";
const LOGIN_URL: &str = "https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F";
const BLANK_URL: &str = "about:blank";
/// Le lecteur web refuse le moteur d'une vue embarquée s'il ne se présente pas comme Safari.
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
/// Hauteur laissée à la barre de l'app au-dessus de la page de connexion.
pub const LOGIN_BAR_HEIGHT: f64 = 56.0;
const ID_LENGTH: usize = 22;
const STEP_LIMIT: usize = 60;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ProbeMessage {
    RadioStep { step: String },
    RadioResult { playlist: Option<String>, error: Option<String> },
    RadioSession { logged_in: bool },
}

pub fn is_id(value: &str) -> bool {
    value.len() == ID_LENGTH && value.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

pub fn clean_step(step: &str) -> String {
    step.chars().filter(|c| c.is_ascii_alphanumeric() || *c == ' ').take(STEP_LIMIT).collect()
}

pub fn track_url(track_id: &str) -> String {
    format!("{PLAYER_ORIGIN}track/{track_id}")
}

pub fn bounds(window: &Window) -> Rect {
    let size: LogicalSize<f64> = window.inner_size().to_logical(window.scale_factor());
    Rect {
        position: LogicalPosition::new(0.0, LOGIN_BAR_HEIGHT).into(),
        size: LogicalSize::new(size.width, (size.height - LOGIN_BAR_HEIGHT).max(0.0)).into(),
    }
}

pub fn build(window: &Window, on_message: impl Fn(ProbeMessage) + 'static) -> wry::Result<WebView> {
    WebViewBuilder::new()
        .with_url(BLANK_URL)
        .with_visible(false)
        .with_focused(false)
        .with_bounds(bounds(window))
        .with_user_agent(USER_AGENT)
        .with_initialization_script(PROBE_SCRIPT)
        .with_new_window_req_handler(|_url, _features| NewWindowResponse::Deny)
        .with_ipc_handler(move |request| {
            // Seule la page du lecteur web parle à Rust, pas les pages de connexion ni leurs cadres.
            if !request.uri().to_string().starts_with(PLAYER_ORIGIN) {
                return;
            }
            match serde_json::from_str::<ProbeMessage>(request.body()) {
                Ok(message) => on_message(message),
                Err(error) => eprintln!("[radio] message illisible : {error}"),
            }
        })
        .build_as_child(window)
}

pub fn show_login(view: &WebView, window: &Window) -> wry::Result<()> {
    view.set_bounds(bounds(window))?;
    view.load_url(LOGIN_URL)?;
    view.set_visible(true)
}

pub fn park(view: &WebView) -> wry::Result<()> {
    view.set_visible(false)?;
    view.load_url(BLANK_URL)
}
