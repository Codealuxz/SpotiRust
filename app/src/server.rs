use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, OnceLock};
use std::thread;

use oauth2::url::Url;
use tiny_http::{Header, Request, Response, Server};

use crate::auth::Auth;
use crate::config::{CALLBACK_PATH, LOOPBACK_ADDRESS, UI_DIRECTORY_VARIABLE};

// Images et sons : seulement l'app et Spotify. Avec « https: », un script de plugin pourrait faire sortir
// un jeton dans l'adresse d'une image.
const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self' https://sdk.scdn.co; frame-src https://sdk.scdn.co; img-src 'self' data: https://*.scdn.co https://*.spotifycdn.com https://*.fbsbx.com; style-src 'self' 'unsafe-inline'; connect-src 'self' https://*.spotify.com wss://*.spotify.com https://*.scdn.co wss://jam.codealuxz.fr; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
// Images des plugins : un SVG ouvert seul n'exécute rien et ne charge rien.
const ART_POLICY: &str = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const HTML: &str = "text/html; charset=utf-8";
const CSS: &str = "text/css; charset=utf-8";
const JAVASCRIPT: &str = "text/javascript; charset=utf-8";

const NOTICE_PAGE_START: &str = "<!doctype html><html lang=\"fr\"><meta charset=\"utf-8\"><title>SpotiRust</title><body style=\"background:#121110;color:#ece7df;font:16px 'Avenir Next',-apple-system,sans-serif;padding:48px\"><h1 style=\"font-size:20px;font-weight:600\">";
const NOTICE_PAGE_END: &str = "</h1></body></html>";
const LOGIN_SUCCESS: &str = "Connexion réussie. Tu peux fermer cet onglet et revenir à SpotiRust.";
const LOGIN_FAILURE: &str = "Connexion refusée ou invalide. Relance-la depuis SpotiRust.";
const SBM_LOGIN_SUCCESS: &str = "Crossfade est connecté. Tu peux fermer cet onglet et revenir à SpotiRust.";
const NOT_FOUND: &str = "Page introuvable.";

struct Asset {
    path: &'static str,
    file: &'static str,
    content_type: &'static str,
    embedded: &'static str,
}

const ASSETS: [Asset; 74] = [
    Asset { path: "/", file: "index.html", content_type: HTML, embedded: include_str!("../ui/index.html") },
    Asset { path: "/app.css", file: "app.css", content_type: CSS, embedded: include_str!("../ui/app.css") },
    Asset { path: "/js/main.js", file: "js/main.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/main.js") },
    Asset { path: "/js/bridge.js", file: "js/bridge.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/bridge.js") },
    Asset { path: "/js/api.js", file: "js/api.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/api.js") },
    Asset { path: "/js/trame-loader.js", file: "js/trame-loader.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/trame-loader.js") },
    Asset { path: "/js/shortcuts.js", file: "js/shortcuts.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/shortcuts.js") },
    Asset { path: "/js/history.js", file: "js/history.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/history.js") },
    Asset { path: "/js/dj-set.js", file: "js/dj-set.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/dj-set.js") },
    Asset { path: "/js/retro.js", file: "js/retro.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/retro.js") },
    Asset { path: "/js/genres.js", file: "js/genres.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/genres.js") },
    Asset { path: "/js/update.js", file: "js/update.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/update.js") },
    Asset { path: "/js/charts.js", file: "js/charts.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/charts.js") },
    Asset { path: "/js/desk.js", file: "js/desk.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/desk.js") },
    Asset { path: "/js/podcasts.js", file: "js/podcasts.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/podcasts.js") },
    Asset { path: "/js/playlist-tools.js", file: "js/playlist-tools.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/playlist-tools.js") },
    Asset { path: "/js/listenbrainz.js", file: "js/listenbrainz.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/listenbrainz.js") },
    Asset { path: "/js/smart.js", file: "js/smart.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/smart.js") },
    Asset { path: "/mini.html", file: "mini.html", content_type: HTML, embedded: include_str!("../ui/mini.html") },
    Asset { path: "/mini.css", file: "mini.css", content_type: CSS, embedded: include_str!("../ui/mini.css") },
    Asset { path: "/js/mini.js", file: "js/mini.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/mini.js") },
    Asset { path: "/js/mix-art.js", file: "js/mix-art.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/mix-art.js") },
    Asset { path: "/js/media-pause.js", file: "js/media-pause.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/media-pause.js") },
    Asset { path: "/js/playlist-insights.js", file: "js/playlist-insights.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/playlist-insights.js") },
    Asset { path: "/js/settings-backup.js", file: "js/settings-backup.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/settings-backup.js") },
    Asset { path: "/js/capture-access.js", file: "js/capture-access.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/capture-access.js") },
    Asset { path: "/js/scale.js", file: "js/scale.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/scale.js") },
    Asset { path: "/js/window-frame.js", file: "js/window-frame.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/window-frame.js") },
    Asset { path: "/js/account-sync.js", file: "js/account-sync.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/account-sync.js") },
    Asset { path: "/js/device-name.js", file: "js/device-name.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/device-name.js") },
    Asset { path: "/js/cover-viewer.js", file: "js/cover-viewer.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/cover-viewer.js") },
    Asset { path: "/js/mixes.js", file: "js/mixes.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/mixes.js") },
    Asset { path: "/js/roulette.js", file: "js/roulette.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/roulette.js") },
    Asset { path: "/js/excluded.js", file: "js/excluded.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/excluded.js") },
    Asset { path: "/js/building.js", file: "js/building.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/building.js") },
    Asset { path: "/js/liked-library.js", file: "js/liked-library.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/liked-library.js") },
    Asset { path: "/js/smart-shuffle.js", file: "js/smart-shuffle.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/smart-shuffle.js") },
    Asset { path: "/js/rewind.js", file: "js/rewind.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/rewind.js") },
    Asset { path: "/js/cover-theme.js", file: "js/cover-theme.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/cover-theme.js") },
    Asset { path: "/js/output-eq.js", file: "js/output-eq.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/output-eq.js") },
    Asset { path: "/js/sleep-timer.js", file: "js/sleep-timer.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/sleep-timer.js") },
    Asset { path: "/js/output-pause.js", file: "js/output-pause.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/output-pause.js") },
    Asset { path: "/js/palette.js", file: "js/palette.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/palette.js") },
    Asset { path: "/js/thermal.js", file: "js/thermal.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/thermal.js") },
    Asset { path: "/js/dom.js", file: "js/dom.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/dom.js") },
    Asset { path: "/js/icons.js", file: "js/icons.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/icons.js") },
    Asset { path: "/js/player.js", file: "js/player.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/player.js") },
    Asset { path: "/fx.css", file: "fx.css", content_type: CSS, embedded: include_str!("../ui/fx.css") },
    Asset { path: "/sidepanel.css", file: "sidepanel.css", content_type: CSS, embedded: include_str!("../ui/sidepanel.css") },
    Asset { path: "/js/library.js", file: "js/library.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/library.js") },
    Asset { path: "/js/fx-ui.js", file: "js/fx-ui.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/fx-ui.js") },
    Asset { path: "/js/plugins.js", file: "js/plugins.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/plugins.js") },
    Asset { path: "/js/sidepanel.js", file: "js/sidepanel.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/sidepanel.js") },
    Asset { path: "/js/fx.js", file: "js/fx.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/fx.js") },
    Asset { path: "/js/views.js", file: "js/views.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/views.js") },
    Asset { path: "/menu.css", file: "menu.css", content_type: CSS, embedded: include_str!("../ui/menu.css") },
    Asset { path: "/js/discover.js", file: "js/discover.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/discover.js") },
    Asset { path: "/js/thumbs.js", file: "js/thumbs.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/thumbs.js") },
    Asset { path: "/js/thumb-fx.js", file: "js/thumb-fx.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/thumb-fx.js") },
    Asset { path: "/js/thumb-picker.js", file: "js/thumb-picker.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/thumb-picker.js") },
    Asset { path: "/js/theme.js", file: "js/theme.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/theme.js") },
    Asset { path: "/js/jam.js", file: "js/jam.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/jam.js") },
    Asset { path: "/js/jam-ui.js", file: "js/jam-ui.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/jam-ui.js") },
    Asset { path: "/js/platform.js", file: "js/platform.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/platform.js") },
    Asset { path: "/js/haptics.js", file: "js/haptics.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/haptics.js") },
    Asset { path: "/js/toast.js", file: "js/toast.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/toast.js") },
    Asset { path: "/js/stage-prefs.js", file: "js/stage-prefs.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/stage-prefs.js") },
    Asset { path: "/js/flow-bg.js", file: "js/flow-bg.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/flow-bg.js") },
    Asset { path: "/js/recommend.js", file: "js/recommend.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/recommend.js") },
    Asset { path: "/js/lyrics.js", file: "js/lyrics.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/lyrics.js") },
    Asset { path: "/js/lyrics-credits.js", file: "js/lyrics-credits.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/lyrics-credits.js") },
    Asset { path: "/js/menu.js", file: "js/menu.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/menu.js") },
    Asset { path: "/js/actions.js", file: "js/actions.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/actions.js") },
    Asset { path: "/js/sidebar-playlists.js", file: "js/sidebar-playlists.js", content_type: JAVASCRIPT, embedded: include_str!("../ui/js/sidebar-playlists.js") },
];

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("en-tête statique valide")
}

// Les fichiers embarqués ne changent qu'avec le binaire : leur empreinte laisse WebKit garder sa copie
// (et le code déjà compilé) d'un lancement à l'autre, au prix d'une simple revalidation.
fn respond(request: Request, status: u16, content_type: &str, body: Vec<u8>, etag: Option<&str>) {
    let mut response = Response::from_data(body)
        .with_status_code(status)
        .with_header(header("Content-Type", content_type))
        .with_header(header("Content-Security-Policy", CONTENT_SECURITY_POLICY))
        .with_header(header("X-Content-Type-Options", "nosniff"))
        .with_header(header("Cache-Control", if etag.is_some() { "no-cache" } else { "no-store" }));
    if let Some(etag) = etag {
        response = response.with_header(header("ETag", etag));
    }
    if let Err(error) = request.respond(response) {
        eprintln!("[serveur] réponse non envoyée : {error}");
    }
}

fn respond_art(request: Request, rest: &str) {
    let Some((body, content_type)) = crate::boutique::art(rest) else {
        respond_notice(request, 404, NOT_FOUND);
        return;
    };
    let response = Response::from_data(body)
        .with_header(header("Content-Type", content_type))
        .with_header(header("Content-Security-Policy", ART_POLICY))
        .with_header(header("X-Content-Type-Options", "nosniff"))
        .with_header(header("Cache-Control", "private, max-age=86400"));
    if let Err(error) = request.respond(response) {
        eprintln!("[serveur] réponse non envoyée : {error}");
    }
}

fn respond_notice(request: Request, status: u16, message: &str) {
    let page = format!("{NOTICE_PAGE_START}{message}{NOTICE_PAGE_END}");
    respond(request, status, HTML, page.into_bytes(), None);
}

// En développement, la variable d'environnement sert les fichiers depuis le disque
// pour modifier l'interface sans recompiler. Seuls les noms de la table sont servis.
pub fn ui_source(file: &str, embedded: &str) -> Vec<u8> {
    if let Ok(directory) = std::env::var(UI_DIRECTORY_VARIABLE) {
        match std::fs::read(std::path::Path::new(&directory).join(file)) {
            Ok(body) => return body,
            Err(error) => eprintln!("[serveur] {file} illisible sur le disque : {error}"),
        }
    }
    embedded.as_bytes().to_vec()
}

fn etag_of(asset: &Asset) -> &'static str {
    static TAGS: OnceLock<Vec<String>> = OnceLock::new();
    let tags = TAGS.get_or_init(|| {
        ASSETS
            .iter()
            .map(|asset| {
                let mut hasher = DefaultHasher::new();
                asset.embedded.hash(&mut hasher);
                format!("\"{:016x}\"", hasher.finish())
            })
            .collect()
    });
    let index = ASSETS.iter().position(|entry| entry.path == asset.path).unwrap_or(0);
    &tags[index]
}

fn serve_asset(request: Request, asset: &Asset) {
    if std::env::var_os(UI_DIRECTORY_VARIABLE).is_some() {
        respond(request, 200, asset.content_type, ui_source(asset.file, asset.embedded), None);
        return;
    }
    let etag = etag_of(asset);
    let unchanged = request
        .headers()
        .iter()
        .any(|h| h.field.equiv("If-None-Match") && h.value.as_str() == etag);
    if unchanged {
        respond(request, 304, asset.content_type, Vec::new(), Some(etag));
    } else {
        respond(request, 200, asset.content_type, asset.embedded.as_bytes().to_vec(), Some(etag));
    }
}

fn has_expected_host(request: &Request) -> bool {
    request
        .headers()
        .iter()
        .any(|h| h.field.equiv("Host") && h.value.as_str() == LOOPBACK_ADDRESS)
}

fn handle_callback(request: Request, url: &Url, auth: &Auth, on_auth_change: &dyn Fn()) {
    let parameter = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    let result = match (parameter("code"), parameter("state")) {
        (Some(code), Some(state)) => auth.finish_login(&code, &state),
        _ => Err(format!(
            "autorisation refusée : {}",
            parameter("error").unwrap_or_else(|| "code absent".to_string())
        )),
    };
    match result {
        Ok(()) => {
            respond_notice(request, 200, LOGIN_SUCCESS);
            on_auth_change();
        }
        Err(error) => {
            eprintln!("[auth] {error}");
            respond_notice(request, 400, LOGIN_FAILURE);
        }
    }
}

fn handle_sbm_callback(request: Request, url: &Url) {
    let parameter = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
    let result = match (parameter("code"), parameter("state")) {
        (Some(code), Some(state)) => crate::sbm::finish_login(&code, &state),
        _ => Err(format!("autorisation refusée : {}", parameter("error").unwrap_or_else(|| "code absent".to_string()))),
    };
    match result {
        Ok(()) => respond_notice(request, 200, SBM_LOGIN_SUCCESS),
        Err(error) => {
            eprintln!("[sbm] {error}");
            respond_notice(request, 400, LOGIN_FAILURE);
        }
    }
}

/// `route` reçoit d'abord chaque requête vérifiée et la rend si elle ne la concerne pas.
pub fn serve(server: Server, auth: Arc<Auth>, on_auth_change: impl Fn(), route: impl Fn(Request, &Url) -> Option<Request>) {
    for request in server.incoming_requests() {
        if !has_expected_host(&request) {
            respond_notice(request, 400, NOT_FOUND);
            continue;
        }
        let Ok(url) = Url::parse(&format!("http://{LOOPBACK_ADDRESS}{}", request.url())) else {
            respond_notice(request, 400, NOT_FOUND);
            continue;
        };
        if url.path() == CALLBACK_PATH {
            handle_callback(request, &url, &auth, &on_auth_change);
            continue;
        }
        if url.path() == crate::sbm::CALLBACK_PATH {
            handle_sbm_callback(request, &url);
            continue;
        }
        if let Some(id) = url.path().strip_prefix(crate::sbm::STREAM_PREFIX) {
            let id = id.to_string();
            thread::spawn(move || crate::sbm::serve_stream(request, &id, &url));
            continue;
        }
        if let Some(rest) = url.path().strip_prefix("/plugins/") {
            match crate::plugins::resolve_file(rest) {
                Some((body, content_type)) => respond(request, 200, content_type, body, None),
                None => respond_notice(request, 404, NOT_FOUND),
            }
            continue;
        }
        if let Some(rest) = url.path().strip_prefix("/store/") {
            let rest = rest.to_string();
            thread::spawn(move || respond_art(request, &rest));
            continue;
        }
        let Some(request) = route(request, &url) else { continue };
        match ASSETS.iter().find(|asset| asset.path == url.path()) {
            Some(asset) => serve_asset(request, asset),
            None => respond_notice(request, 404, NOT_FOUND),
        }
    }
}
