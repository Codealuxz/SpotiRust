//! Recherche d'une version plus récente parmi les publications GitHub du projet, et mise à jour automatique.
//!
//! Mac, Windows installé et Linux installé dans le dossier personnel : la nouvelle version est téléchargée en arrière-plan, son empreinte SHA-256 comparée à
//! celle publiée avec la release, puis elle s'installe à la fermeture de l'app (ou tout de suite, sur demande).
//! Windows portable : rien ne s'installe, la page de téléchargement s'ouvre.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use oauth2::reqwest;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const LATEST_URL: &str = "https://api.github.com/repos/Codealuxz/SpotiRust/releases/latest";
// Adresse fixe : ni l'interface ni la réponse du réseau ne choisissent ce que le navigateur ouvre.
const RELEASE_PAGE: &str = "https://github.com/Codealuxz/SpotiRust/releases/latest";
const USER_AGENT: &str = concat!("SpotiRust/", env!("CARGO_PKG_VERSION"));
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const TAG_MAX: usize = 32;
/// Seuls les fichiers des releases de ce dépôt sont téléchargés, quoi que dise la réponse de l'API.
const DOWNLOAD_PREFIX: &str = "https://github.com/Codealuxz/SpotiRust/releases/download/";
const CHECKSUMS: &str = "SHA256SUMS.txt";
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const DOWNLOAD_MAX_BYTES: u64 = 400 * 1024 * 1024;
const UPDATES_DIR: &str = "updates";
#[cfg(windows)]
const UNINSTALLER: &str = "unins000.exe";

/// Fichier prêt à installer, appliqué à la fermeture.
static PENDING: Mutex<Option<PathBuf>> = Mutex::new(None);
static RELAUNCH: AtomicBool = AtomicBool::new(false);

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<ReleaseAsset>,
}

#[derive(Deserialize)]
struct ReleaseAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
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

fn latest_release(http: &reqwest::blocking::Client) -> Result<(Vec<u64>, Release), String> {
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
    let version = parse(&release.tag_name).ok_or("numéro de version illisible")?;
    Ok((version, release))
}

fn label(version: &[u64]) -> String {
    version.iter().map(u64::to_string).collect::<Vec<_>>().join(".")
}

/// Le fichier de release qui convient à cette installation, ou rien si elle ne sait pas se mettre à jour seule.
fn asset_name(version: &str) -> Option<String> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return Some(format!("SpotiRust-{version}-macos-arm64.zip"));
    #[cfg(windows)]
    {
        let installed = std::env::current_exe().ok()?.parent()?.join(UNINSTALLER).exists();
        return installed.then(|| format!("SpotiRust-{version}-windows-x64-setup.exe"));
    }
    // Linux : seulement un binaire posé dans le dossier personnel (install.sh le met dans ~/.local/bin), que l'app peut
    // remplacer sans droits d'administrateur. Un binaire installé par le système reste à mettre à jour à la main.
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        let exe = std::env::current_exe().ok()?;
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        return exe.starts_with(&home).then(|| format!("SpotiRust-{version}-linux-x64.tar.gz"));
    }
    #[allow(unreachable_code)]
    {
        let _ = version;
        None
    }
}

pub fn can_self_update() -> bool {
    asset_name(CURRENT).is_some()
}

pub fn check(http: &reqwest::blocking::Client) -> Value {
    let current = parse(CURRENT).unwrap_or_default();
    match latest_release(http) {
        Ok((found, _)) => {
            json!({ "status": "ok", "current": CURRENT, "latest": label(&found), "newer": is_newer(&found, &current), "auto": can_self_update() })
        }
        Err(error) => {
            eprintln!("[mise à jour] {error}");
            json!({ "status": "error", "current": CURRENT })
        }
    }
}

fn fetch_bytes(http: &reqwest::blocking::Client, asset: &ReleaseAsset) -> Result<Vec<u8>, String> {
    if !asset.browser_download_url.starts_with(DOWNLOAD_PREFIX) {
        return Err("adresse de téléchargement inattendue".into());
    }
    if asset.size > DOWNLOAD_MAX_BYTES {
        return Err("fichier trop lourd".into());
    }
    let response = http.get(&asset.browser_download_url).header("User-Agent", USER_AGENT).timeout(DOWNLOAD_TIMEOUT).send().map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("statut {}", response.status().as_u16()));
    }
    let bytes = response.bytes().map_err(|e| e.to_string())?;
    if bytes.len() as u64 > DOWNLOAD_MAX_BYTES {
        return Err("fichier trop lourd".into());
    }
    Ok(bytes.to_vec())
}

fn expected_hash(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let (hash, file) = line.split_once(char::is_whitespace)?;
        (file.trim().trim_start_matches('*') == name).then(|| hash.trim().to_lowercase())
    })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Télécharge et vérifie la dernière version ; elle sera installée à la fermeture de l'app.
pub fn download(http: &reqwest::blocking::Client) -> Value {
    match prepare(http) {
        Ok(version) => json!({ "status": "ready", "version": version }),
        Err(error) => {
            eprintln!("[mise à jour] {error}");
            json!({ "status": "error" })
        }
    }
}

fn prepare(http: &reqwest::blocking::Client) -> Result<String, String> {
    let (found, release) = latest_release(http)?;
    if !is_newer(&found, &parse(CURRENT).unwrap_or_default()) {
        return Err("déjà à jour".into());
    }
    let version = label(&found);
    let name = asset_name(&version).ok_or("mise à jour automatique indisponible ici")?;
    let find = |wanted: &str| release.assets.iter().find(|asset| asset.name == wanted).ok_or_else(|| format!("{wanted} absent de la release"));
    let sums = String::from_utf8(fetch_bytes(http, find(CHECKSUMS)?)?).map_err(|e| e.to_string())?;
    let expected = expected_hash(&sums, &name).ok_or("empreinte absente")?;
    let bytes = fetch_bytes(http, find(&name)?)?;
    if hex(&Sha256::digest(&bytes)) != expected {
        return Err("empreinte différente : fichier rejeté".into());
    }
    let folder = crate::paths::data_dir().ok_or("dossier de l'app introuvable")?.join(UPDATES_DIR);
    let _ = fs::remove_dir_all(&folder);
    let path = folder.join(&name);
    crate::paths::write_private(&path, &bytes).map_err(|e| e.to_string())?;
    println!("[mise à jour] version {version} prête, installée à la fermeture");
    *PENDING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(path);
    Ok(version)
}

/// Demande de redémarrer tout de suite sur la nouvelle version : l'app se ferme, l'installation relance.
pub fn want_relaunch() {
    RELAUNCH.store(true, Ordering::SeqCst);
}

/// Appelé à la fermeture de l'app : lance l'installation préparée, qui attend la fin du processus.
pub fn apply_pending() {
    let Some(path) = PENDING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take() else { return };
    let relaunch = RELAUNCH.load(Ordering::SeqCst);
    if let Err(error) = install(&path, relaunch) {
        eprintln!("[mise à jour] installation impossible : {error}");
    }
}

#[cfg(windows)]
fn install(setup: &Path, relaunch: bool) -> std::io::Result<()> {
    let mut command = std::process::Command::new(setup);
    command.args(["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CLOSEAPPLICATIONS"]);
    if relaunch {
        command.arg("/relaunch=1");
    }
    command.spawn().map(|_| ())
}

/// Remplace le paquet .app une fois l'app fermée, par un petit script détaché (l'app ne peut s'écraser elle-même).
#[cfg(target_os = "macos")]
fn install(archive: &Path, relaunch: bool) -> std::io::Result<()> {
    let exe = std::env::current_exe()?;
    let bundle = exe.ancestors().find(|path| path.extension().is_some_and(|ext| ext == "app")).ok_or_else(|| std::io::Error::other("paquet .app introuvable"))?;
    let script = r#"
pid="$1"; archive="$2"; bundle="$3"; relaunch="$4"
while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
work="$(mktemp -d)" || exit 1
/usr/bin/ditto -x -k "$archive" "$work" || exit 1
[ -d "$work/SpotiRust.app" ] || exit 1
rm -rf "$bundle.old" && mv "$bundle" "$bundle.old" && mv "$work/SpotiRust.app" "$bundle" && rm -rf "$bundle.old" "$work" "$archive"
[ "$relaunch" = "1" ] && /usr/bin/open "$bundle"
"#;
    std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(script)
        .arg("spotirust-update")
        .arg(std::process::id().to_string())
        .arg(archive)
        .arg(bundle)
        .arg(if relaunch { "1" } else { "0" })
        .spawn()
        .map(|_| ())
}

/// Remplace le binaire une fois l'app fermée, avec l'icône posée par install.sh, par un petit script détaché.
#[cfg(target_os = "linux")]
fn install(archive: &Path, relaunch: bool) -> std::io::Result<()> {
    let exe = std::env::current_exe()?;
    let script = r#"
pid="$1"; archive="$2"; exe="$3"; relaunch="$4"
while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
work="$(mktemp -d)" || exit 1
tar -xzf "$archive" -C "$work" || exit 1
dir="$(find "$work" -mindepth 1 -maxdepth 1 -type d -name 'SpotiRust-*' | head -n 1)"
[ -n "$dir" ] && [ -f "$dir/spotirust" ] || exit 1
install -m 755 "$dir/spotirust" "$exe.new" && mv -f "$exe.new" "$exe" || exit 1
share="${XDG_DATA_HOME:-$HOME/.local/share}"
icon="$share/icons/hicolor/256x256/apps/spotirust.png"
[ -f "$icon" ] && [ -f "$dir/spotirust.png" ] && install -m 644 "$dir/spotirust.png" "$icon"
rm -rf "$work" "$archive"
[ "$relaunch" = "1" ] && nohup "$exe" > /dev/null 2>&1 < /dev/null &
exit 0
"#;
    std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(script)
        .arg("spotirust-update")
        .arg(std::process::id().to_string())
        .arg(archive)
        .arg(exe)
        .arg(if relaunch { "1" } else { "0" })
        .spawn()
        .map(|_| ())
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn install(_: &Path, _: bool) -> std::io::Result<()> {
    Err(std::io::Error::other("non pris en charge"))
}

pub fn open_page() {
    if let Err(error) = crate::paths::open_in_browser(RELEASE_PAGE) {
        eprintln!("[mise à jour] page non ouverte : {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::{expected_hash, is_newer, parse};

    #[test]
    fn finds_the_published_hash() {
        let sums = "ABC123  SpotiRust-1.4.0-macos-arm64.zip\ndef456 *SpotiRust-1.4.0-windows-x64-setup.exe\n";
        assert_eq!(expected_hash(sums, "SpotiRust-1.4.0-macos-arm64.zip").as_deref(), Some("abc123"));
        assert_eq!(expected_hash(sums, "SpotiRust-1.4.0-windows-x64-setup.exe").as_deref(), Some("def456"));
        assert_eq!(expected_hash(sums, "autre.zip"), None);
    }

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
