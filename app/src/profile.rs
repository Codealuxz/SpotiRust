//! Compte Spotify en cours. Chaque compte a son dossier de réponses gardées : changer d'app développeur
//! sur le même compte garde tout, et revenir sur un compte après en avoir essayé un autre retrouve le sien.

use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use oauth2::reqwest;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::auth::Auth;

const FOLDER: &str = "accounts";
const LAST_FILE: &str = "account.json";
const ME_URL: &str = "https://api.spotify.com/v1/me";
const ME_TIMEOUT: Duration = Duration::from_secs(5);
// Le nom du dossier est tiré de l'identifiant Spotify : il ne se lit pas tel quel sur le disque.
const KEY_LENGTH: usize = 16;
// Réponses et index des likes gardés avant le rangement par compte : rattachés au premier compte reconnu.
const LEGACY_ENTRIES: [&str; 2] = ["api-cache", "liked-index.json"];

static CURRENT: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn last_path() -> Option<PathBuf> {
    Some(crate::paths::data_dir()?.join(LAST_FILE))
}

fn current() -> MutexGuard<'static, Option<String>> {
    CURRENT
        .get_or_init(|| {
            let stored = last_path()
                .and_then(|path| fs::read(path).ok())
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|value| value["key"].as_str().map(str::to_string))
                .filter(|key| is_key(key));
            Mutex::new(stored)
        })
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn is_key(key: &str) -> bool {
    key.len() == KEY_LENGTH && key.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn key_of(user_id: &str) -> String {
    let digest = Sha256::digest(user_id.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>()[..KEY_LENGTH].to_string()
}

/// Dossier du compte en cours ; aucun tant qu'aucun compte n'est reconnu.
pub fn dir() -> Option<PathBuf> {
    if cfg!(test) {
        return None;
    }
    let key = current().clone()?;
    Some(crate::paths::data_dir()?.join(FOLDER).join(key))
}

fn migrate_legacy(key: &str) {
    let Some(base) = crate::paths::data_dir() else { return };
    let target = base.join(FOLDER).join(key);
    if let Err(error) = fs::create_dir_all(&target) {
        eprintln!("[compte] dossier non créé : {error}");
        return;
    }
    for name in LEGACY_ENTRIES {
        let (from, to) = (base.join(name), target.join(name));
        if from.exists() && !to.exists() && let Err(error) = fs::rename(&from, &to) {
            eprintln!("[compte] ancienne mémoire non rangée ({name}) : {error}");
        }
    }
}

/// Passe sur le cache d'un autre compte, ou sur aucun (`None`) : rien n'est effacé, seulement mis de côté.
pub fn switch(key: Option<String>) {
    if *current() == key {
        return;
    }
    crate::shelf::flush();
    let first = current().is_none() && last_path().is_some_and(|path| !path.exists());
    if let Some(key) = &key {
        if first {
            migrate_legacy(key);
        }
        if let Some(path) = last_path() {
            let written = crate::paths::write_private(&path, serde_json::json!({ "key": key }).to_string().as_bytes());
            if let Err(error) = written {
                eprintln!("[compte] dernier compte non enregistré : {error}");
            }
        }
    }
    *current() = key;
    crate::api::forget_memory();
    crate::shelf::reload();
    crate::liked::reload();
    println!("[compte] cache du compte {}", if current().is_some() { "chargé" } else { "mis de côté" });
}

/// Demande à Spotify à qui appartient la session, puis range le cache en conséquence.
/// Hors du cache exprès : la réponse gardée serait celle de l'ancien compte.
pub fn identify(auth: &Auth, http: &reqwest::blocking::Client) {
    let Ok(token) = auth.access_token() else {
        switch(None);
        return;
    };
    let reply = http
        .get(ME_URL)
        .bearer_auth(token)
        .timeout(ME_TIMEOUT)
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .and_then(reqwest::blocking::Response::text);
    match reply {
        Ok(text) => match serde_json::from_str::<Value>(&text).ok().as_ref().and_then(|me| me["id"].as_str()).filter(|id| !id.is_empty()) {
            Some(id) => switch(Some(key_of(id))),
            None => eprintln!("[compte] réponse sans identifiant"),
        },
        // Sans réponse, le cache en place reste : mieux vaut celui du dernier compte qu'aucun.
        Err(error) => eprintln!("[compte] compte non vérifié : {}", error.status().map_or_else(|| "réseau".to_string(), |status| status.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn la_cle_est_stable_et_ne_montre_pas_l_identifiant() {
        let key = key_of("utilisateur-exemple");
        assert_eq!(key, key_of("utilisateur-exemple"));
        assert_ne!(key, key_of("autre-utilisateur"));
        assert!(is_key(&key));
        assert!(!key.contains("utilisateur"));
    }
}
