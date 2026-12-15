//! Les apps Spotify (Client ID) enregistrées par l'utilisateur, en plus de celle fournie avec SpotiRust.

use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::config::REDIRECT_URI;

const STORE_FILE: &str = "apps.json";
const MAX_EXTRA_APPS: usize = 5;
const CLIENT_ID_LENGTH: usize = 32;
const MAX_NAME_LENGTH: usize = 40;
const BUILT_IN_NAME: &str = "App fournie avec SpotiRust";
const DEFAULT_NAME: &str = "Mon app Spotify";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpotifyApp {
    client_id: String,
    name: String,
}

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    active: Option<String>,
    apps: Vec<SpotifyApp>,
}

pub struct AppStore {
    built_in: String,
    path: Option<PathBuf>,
    stored: Mutex<Stored>,
}

pub fn normalize_id(raw: &str) -> Result<String, String> {
    let id = raw.trim().to_ascii_lowercase();
    if id.len() == CLIENT_ID_LENGTH && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(id)
    } else {
        Err("Un Client ID Spotify fait 32 caractères (chiffres et lettres de a à f).".to_string())
    }
}

fn normalize_name(raw: &str) -> String {
    let name: String = raw.trim().chars().filter(|c| !c.is_control()).take(MAX_NAME_LENGTH).collect();
    if name.is_empty() { DEFAULT_NAME.to_string() } else { name }
}

fn store_path() -> Option<PathBuf> {
    Some(crate::paths::data_dir()?.join(STORE_FILE))
}

impl AppStore {
    pub fn load(built_in: String) -> Self {
        let path = store_path();
        let mut stored: Stored = path
            .as_ref()
            .and_then(|path| fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        // Le fichier est modifiable à la main : rien n'en sort sans être revalidé.
        let mut apps: Vec<SpotifyApp> = Vec::new();
        for app in stored.apps.drain(..) {
            let Ok(client_id) = normalize_id(&app.client_id) else { continue };
            // Celle qui double l'app fournie reste dans le fichier : une version compilée sans elle en aura besoin.
            if apps.iter().any(|known| known.client_id == client_id) {
                continue;
            }
            apps.push(SpotifyApp { client_id, name: normalize_name(&app.name) });
        }
        apps.truncate(MAX_EXTRA_APPS);
        stored.active = stored.active.filter(|active| apps.iter().any(|app| &app.client_id == active));
        stored.apps = apps;
        Self { built_in, path, stored: Mutex::new(stored) }
    }

    fn stored(&self) -> MutexGuard<'_, Stored> {
        self.stored.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn save(&self, stored: &Stored) -> Result<(), String> {
        let path = self.path.as_ref().ok_or("Dossier de l'app introuvable.")?;
        let failed = |error: std::io::Error| format!("Enregistrement impossible : {error}");
        if let Some(folder) = path.parent() {
            fs::create_dir_all(folder).map_err(failed)?;
        }
        let bytes = serde_json::to_vec_pretty(stored).map_err(|error| error.to_string())?;
        fs::write(path, bytes).map_err(failed)
    }

    pub fn active(&self) -> String {
        self.stored().active.clone().unwrap_or_else(|| self.built_in.clone())
    }

    pub fn add(&self, client_id: &str, name: &str) -> Result<String, String> {
        let client_id = normalize_id(client_id)?;
        let mut stored = self.stored();
        if client_id == self.built_in || stored.apps.iter().any(|app| app.client_id == client_id) {
            return Err("Cette app est déjà dans la liste.".to_string());
        }
        if stored.apps.len() >= MAX_EXTRA_APPS {
            return Err(format!("{MAX_EXTRA_APPS} apps au maximum : retires-en une d'abord."));
        }
        stored.apps.push(SpotifyApp { client_id: client_id.clone(), name: normalize_name(name) });
        self.save(&stored)?;
        Ok(client_id)
    }

    pub fn select(&self, client_id: &str) -> Result<String, String> {
        let mut stored = self.stored();
        if client_id == self.built_in {
            stored.active = None;
        } else if stored.apps.iter().any(|app| app.client_id == client_id) {
            stored.active = Some(client_id.to_string());
        } else {
            return Err("App inconnue.".to_string());
        }
        self.save(&stored)?;
        Ok(stored.active.clone().unwrap_or_else(|| self.built_in.clone()))
    }

    pub fn remove(&self, client_id: &str) -> Result<(), String> {
        let mut stored = self.stored();
        let count = stored.apps.len();
        stored.apps.retain(|app| app.client_id != client_id);
        if stored.apps.len() == count {
            return Err("App inconnue.".to_string());
        }
        if stored.active.as_deref() == Some(client_id) {
            stored.active = None;
        }
        self.save(&stored)
    }

    pub fn describe(&self, logged_in: bool) -> Value {
        let stored = self.stored();
        let active = stored.active.as_deref().unwrap_or(&self.built_in);
        let entry = |client_id: &str, name: &str, built_in: bool| {
            json!({ "clientId": client_id, "name": name, "builtIn": built_in, "active": client_id == active })
        };
        // Compilée sans identifiant, l'app n'en fournit aucune : l'utilisateur relie la sienne.
        let mut apps = if self.built_in.is_empty() { Vec::new() } else { vec![entry(&self.built_in, BUILT_IN_NAME, true)] };
        apps.extend(stored.apps.iter().filter(|app| app.client_id != self.built_in).map(|app| entry(&app.client_id, &app.name, false)));
        json!({ "apps": apps, "loggedIn": logged_in, "redirectUri": REDIRECT_URI, "max": MAX_EXTRA_APPS })
    }
}
