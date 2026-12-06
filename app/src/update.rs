//! Recherche d'une version plus récente parmi les publications GitHub du projet.
//!
//! L'app n'est pas signée : elle ne se remplace pas toute seule, elle prévient et ouvre la page de téléchargement.

use oauth2::reqwest;
use serde::Deserialize;
use serde_json::{Value, json};

const LATEST_URL: &str = "https://api.github.com/repos/Codealuxz/SpotiRust/releases/latest";
// Adresse fixe : ni l'interface ni la réponse du réseau ne choisissent ce que le navigateur ouvre.
const RELEASE_PAGE: &str = "https://github.com/Codealuxz/SpotiRust/releases/latest";
const USER_AGENT: &str = concat!("SpotiRust/", env!("CARGO_PKG_VERSION"));
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const TAG_MAX: usize = 32;

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

/// « v1.2.0 » ou « 1.2 » en nombres comparables ; tout autre format est refusé.
fn parse(tag: &str) -> Option<Vec<u64>> {
    let digits = tag.trim().trim_start_matches(['v', 'V']);
    if digits.is_empty() || digits.len() > TAG_MAX {
        return None;
    }
    digits.split('.').map(|part| part.parse().ok()).collect()
}

fn is_newer(latest: &[u64], current: &[u64]) -> bool {
    let width = latest.len().max(current.len());
    let padded = |parts: &[u64]| (0..width).map(|index| parts.get(index).copied().unwrap_or(0)).collect::<Vec<_>>();
    padded(latest) > padded(current)
}

fn latest(http: &reqwest::blocking::Client) -> Result<Vec<u64>, String> {
    let response = http
        .get(LATEST_URL)
        .header("User-Agent", USER_AGENT)
        .header("Accept", "application/vnd.github+json")
        .send()
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("statut {}", response.status().as_u16()));
    }
    let release: Release = serde_json::from_str(&response.text().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    if release.draft || release.prerelease {
        return Err("publication non finale".into());
    }
    parse(&release.tag_name).ok_or_else(|| "numéro de version illisible".into())
}

pub fn check(http: &reqwest::blocking::Client) -> Value {
    let current = parse(CURRENT).unwrap_or_default();
    match latest(http) {
        Ok(found) => {
            let label = found.iter().map(u64::to_string).collect::<Vec<_>>().join(".");
            json!({ "status": "ok", "current": CURRENT, "latest": label, "newer": is_newer(&found, &current) })
        }
        Err(error) => {
            eprintln!("[mise à jour] {error}");
            json!({ "status": "error", "current": CURRENT })
        }
    }
}

pub fn open_page() {
    if let Err(error) = crate::paths::open_in_browser(RELEASE_PAGE) {
        eprintln!("[mise à jour] page non ouverte : {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::{is_newer, parse};

    #[test]
    fn compares_versions() {
        let version = |tag| parse(tag).unwrap();
        assert!(is_newer(&version("v1.0.1"), &version("1.0.0")));
        assert!(is_newer(&version("1.10.0"), &version("1.9.3")));
        assert!(is_newer(&version("2"), &version("1.9.9")));
        assert!(!is_newer(&version("1.0"), &version("1.0.0")));
        assert!(!is_newer(&version("0.9.9"), &version("1.0.0")));
        assert!(parse("latest").is_none());
        assert!(parse("1.0.0-beta").is_none());
    }
}
