//! Boutique : catalogue publié par la CI du dépôt SpotiRust-Plugins, fichiers vérifiés par SHA-256.

use std::path::{Component, Path};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use oauth2::reqwest;
use sha2::{Digest, Sha256};

use crate::plugins;

const BASE: &str = "https://raw.githubusercontent.com/Codealuxz/SpotiRust-Plugins/dist";

// Pour essayer un catalogue compilé en local avant de le publier.
fn base() -> String {
    std::env::var("SPOTIRUST_STORE_URL").unwrap_or_else(|_| BASE.to_string())
}
const CACHE_FOR: Duration = Duration::from_secs(600);
const INDEX_LIMIT: usize = 2 * 1024 * 1024;
const FILE_LIMIT: u64 = 16 * 1024 * 1024;
const MARKER: &str = ".boutique";
const STAGING: &str = "plugins-staging";

#[derive(Deserialize)]
struct Index {
    format: u32,
    plugins: Vec<Value>,
}

#[derive(Deserialize)]
struct Listing {
    id: String,
    version: String,
    files: Vec<FileEntry>,
}

#[derive(Deserialize)]
struct FileEntry {
    path: String,
    sha256: String,
    size: u64,
}

static CACHE: Mutex<Option<(Instant, Vec<Value>)>> = Mutex::new(None);

fn fetch(http: &reqwest::blocking::Client, address: &str, limit: u64) -> Result<Vec<u8>, String> {
    let response = http.get(address).send().map_err(|_| "Boutique injoignable".to_string())?;
    if !response.status().is_success() {
        return Err(format!("Boutique : réponse {}", response.status().as_u16()));
    }
    if response.content_length().is_some_and(|length| length > limit) {
        return Err("fichier trop lourd".into());
    }
    let bytes = response.bytes().map_err(|_| "téléchargement interrompu".to_string())?;
    if bytes.len() as u64 > limit {
        return Err("fichier trop lourd".into());
    }
    Ok(bytes.to_vec())
}

fn catalog(http: &reqwest::blocking::Client, fresh: bool) -> Result<Vec<Value>, String> {
    if !fresh {
        if let Some((at, plugins)) = CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_ref() {
            if at.elapsed() < CACHE_FOR {
                return Ok(plugins.clone());
            }
        }
    }
    let bytes = fetch(http, &format!("{}/index.json", base()), INDEX_LIMIT as u64)?;
    let index: Index = serde_json::from_slice(&bytes).map_err(|_| "catalogue illisible".to_string())?;
    if index.format != 1 {
        return Err("catalogue d'un format plus récent : mets SpotiRust à jour".into());
    }
    *CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((Instant::now(), index.plugins.clone()));
    Ok(index.plugins)
}

/// Catalogue complété de l'état local : installé, version installée, installé depuis la Boutique.
pub fn list(http: &reqwest::blocking::Client, fresh: bool) -> Value {
    let plugins = match catalog(http, fresh) {
        Ok(plugins) => plugins,
        Err(error) => return json!({ "error": error }),
    };
    let installed = plugins::list();
    let folder = plugins::folder();
    let local = |id: &str| installed.as_array().and_then(|list| list.iter().find(|entry| entry["id"] == id)).cloned();
    let items: Vec<Value> = plugins
        .into_iter()
        .filter_map(|mut item| {
            let id = item["id"].as_str()?.to_string();
            let mine = local(&id);
            item["installed"] = mine.as_ref().map_or(Value::Null, |entry| entry["version"].clone());
            item["fromStore"] = json!(folder.as_ref().is_some_and(|folder| folder.join(&id).join(MARKER).is_file()));
            Some(item)
        })
        .collect();
    json!({ "plugins": items })
}

fn safe_relative(path: &str) -> bool {
    let relative = Path::new(path);
    let served = relative
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension == "wasm" || plugins::SERVED.iter().any(|(known, _)| *known == extension));
    served && !path.is_empty() && relative.components().all(|component| matches!(component, Component::Normal(_)))
}

pub fn install(http: &reqwest::blocking::Client, id: &str) -> Result<String, String> {
    if !plugins::valid_id(id) {
        return Err("identifiant invalide".into());
    }
    let item = catalog(http, false)?
        .into_iter()
        .find(|item| item["id"] == id)
        .ok_or("plugin absent du catalogue")?;
    let listing: Listing = serde_json::from_value(item).map_err(|_| "fiche du catalogue illisible".to_string())?;
    if listing.id != id || listing.files.iter().all(|file| file.path != "plugin.json") {
        return Err("fiche du catalogue incomplète".into());
    }
    let folder = plugins::folder().ok_or("dossier des plugins introuvable")?;
    let staging_root = folder.parent().ok_or("dossier des plugins introuvable")?.join(STAGING);
    let staging = staging_root.join(id);
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(|error| error.to_string())?;
    let result = (|| {
        for file in &listing.files {
            if !safe_relative(&file.path) || file.size > FILE_LIMIT {
                return Err(format!("fichier refusé : {}", file.path));
            }
            let bytes = fetch(http, &format!("{}/{id}/{}", base(), file.path), FILE_LIMIT)?;
            let digest = Sha256::digest(&bytes);
            let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
            if hex != file.sha256.to_ascii_lowercase() {
                return Err(format!("{} ne correspond pas au catalogue", file.path));
            }
            let target = staging.join(&file.path);
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            std::fs::write(&target, &bytes).map_err(|error| error.to_string())?;
        }
        std::fs::write(staging.join(MARKER), &listing.version).map_err(|error| error.to_string())?;
        std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
        let destination = folder.join(id);
        let _ = std::fs::remove_dir_all(&destination);
        std::fs::rename(&staging, &destination).map_err(|error| error.to_string())
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    result.map(|()| listing.version)
}

/// Ne retire que ce que la Boutique a installé : un plugin posé à la main reste à l'utilisateur.
pub fn remove(id: &str) -> Result<(), String> {
    if !plugins::valid_id(id) {
        return Err("identifiant invalide".into());
    }
    let folder = plugins::folder().ok_or("dossier des plugins introuvable")?.join(id);
    if !folder.join(MARKER).is_file() {
        return Err("plugin installé à la main : retire son dossier toi-même".into());
    }
    std::fs::remove_dir_all(&folder).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::safe_relative;

    #[test]
    fn only_plain_paths_of_known_types_are_accepted() {
        assert!(safe_relative("plugin.json"));
        assert!(safe_relative("effect.wasm"));
        assert!(safe_relative("img/cover.png"));
        assert!(!safe_relative("../plugin.json"));
        assert!(!safe_relative("/etc/passwd.json"));
        assert!(!safe_relative("run.sh"));
        assert!(!safe_relative(""));
    }
}

#[cfg(test)]
mod live {
    // Contre un catalogue servi en local : SPOTIRUST_STORE_URL=http://127.0.0.1:8765 cargo test boutique_live -- --ignored
    #[test]
    #[ignore = "a besoin d'un catalogue servi"]
    fn boutique_live() {
        let http = crate::api::new_http_client().unwrap();
        let listed = super::list(&http, true);
        let count = listed["plugins"].as_array().map_or(0, Vec::len);
        println!("{count} plugins au catalogue");
        assert!(count > 0, "{listed}");
        for id in ["arrondis", "chorus"] {
            let version = super::install(&http, id).unwrap();
            println!("{id} {version} installé");
        }
        assert!(super::install(&http, "../evil").is_err());
        assert!(super::install(&http, "absent").is_err());
    }
}
