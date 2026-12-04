use std::thread;
use std::time::Duration;

use oauth2::reqwest;
use serde_json::{Map, Value, json};

use crate::api::{self, ApiRequest};
use crate::auth::Auth;

const LOGIN_POLL_INTERVAL: Duration = Duration::from_millis(500);
const SHAPE_DEPTH: usize = 3;
const SAMPLE_TRACK_URI: &str = "spotify:track:4uLU6hMCjMI75M1A2tKUQC";

// Décrit la forme d'une réponse (clés et types) sans jamais afficher de valeur personnelle.
fn shape(value: &Value, depth: usize) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(_) => "bool".to_string(),
        Value::Number(_) => "num".to_string(),
        Value::String(_) => "str".to_string(),
        Value::Array(items) => match items.first() {
            Some(first) if depth > 0 => format!("[{} x{}]", shape(first, depth - 1), items.len()),
            Some(_) => format!("[… x{}]", items.len()),
            None => "[]".to_string(),
        },
        Value::Object(fields) if depth == 0 => format!("{{{} clés}}", fields.len()),
        Value::Object(fields) => {
            let parts: Vec<String> = fields
                .iter()
                .map(|(key, field)| format!("{key}:{}", shape(field, depth - 1)))
                .collect();
            format!("{{{}}}", parts.join(", "))
        }
    }
}

fn get(auth: &Auth, http: &reqwest::blocking::Client, path: &str, query: Value) -> Value {
    let request = ApiRequest {
        id: 0,
        method: "GET".to_string(),
        path: path.to_string(),
        query: query.as_object().cloned().unwrap_or_else(Map::new),
        body: None,
        cached_only: false,
    };
    let response = api::call(auth, http, &request);
    let body: Value = serde_json::from_str(&response.body).unwrap_or(Value::Null);
    println!("[sonde] {} {path} -> {}", response.status, shape(&body, SHAPE_DEPTH));
    body
}

fn first_id(value: &Value, pointer: &str) -> Option<String> {
    value.pointer(pointer)?.as_str().map(str::to_string)
}

pub fn run(auth: &Auth, http: &reqwest::blocking::Client) {
    while !auth.is_logged_in() {
        thread::sleep(LOGIN_POLL_INTERVAL);
    }
    get(auth, http, "/v1/me", json!({}));
    get(auth, http, "/v1/me/tracks", json!({ "limit": 2 }));
    get(auth, http, "/v1/me/albums", json!({ "limit": 2 }));
    let playlists = get(auth, http, "/v1/me/playlists", json!({ "limit": 3 }));
    if let Some(id) = first_id(&playlists, "/items/0/id") {
        get(auth, http, &format!("/v1/playlists/{id}"), json!({}));
        get(auth, http, &format!("/v1/playlists/{id}/items"), json!({ "limit": 2 }));
    }
    let search = get(
        auth,
        http,
        "/v1/search",
        json!({ "q": "daft punk", "type": "track,album,artist,playlist", "limit": 3 }),
    );
    if let Some(id) = first_id(&search, "/albums/items/0/id") {
        get(auth, http, &format!("/v1/albums/{id}"), json!({}));
        get(auth, http, &format!("/v1/albums/{id}/tracks"), json!({ "limit": 2 }));
    }
    if let Some(id) = first_id(&search, "/artists/items/0/id") {
        get(auth, http, &format!("/v1/artists/{id}"), json!({}));
        get(auth, http, &format!("/v1/artists/{id}/albums"), json!({ "limit": 2 }));
        get(auth, http, &format!("/v1/artists/{id}/top-tracks"), json!({}));
    }
    get(auth, http, "/v1/me/player", json!({}));
    get(auth, http, "/v1/me/player/devices", json!({}));
    get(auth, http, "/v1/me/player/queue", json!({}));
    get(auth, http, "/v1/me/player/recently-played", json!({ "limit": 2 }));
    get(auth, http, "/v1/me/top/tracks", json!({ "limit": 2 }));
    get(auth, http, "/v1/me/top/artists", json!({ "limit": 2 }));
    get(auth, http, "/v1/me/following", json!({ "type": "artist", "limit": 2 }));
    get(auth, http, "/v1/me/library/contains", json!({ "uris": SAMPLE_TRACK_URI }));
    println!("[sonde] terminé");
}
