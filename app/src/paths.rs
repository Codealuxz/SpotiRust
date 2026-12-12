use std::io::Write;
use std::path::{Path, PathBuf};
use std::{fs, io};

use crate::config::APP_NAME;

/// Dossier des réglages de l'app : `~/Library/Application Support` sur macOS, `%APPDATA%` sur Windows.
pub fn data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library/Application Support"));
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(not(any(target_os = "macos", windows)))]
    let base = std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config"));
    base.map(|base| base.join(APP_NAME))
}

/// Dossier de la vue web (cookies, cache) : WebView2 en exige un où l'app a le droit d'écrire.
#[cfg(not(target_os = "macos"))]
pub fn web_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let base = std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache"));
    base.map(|base| base.join(APP_NAME).join("WebView"))
}

/// Ouvre une adresse dans le navigateur par défaut, sans passer par un interpréteur de commandes.
pub fn open_in_browser(address: &str) -> std::io::Result<std::process::ExitStatus> {
    #[cfg(windows)]
    let mut command = {
        let mut command = std::process::Command::new("rundll32");
        command.arg("url.dll,FileProtocolHandler");
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(not(any(target_os = "macos", windows)))]
    let mut command = std::process::Command::new("xdg-open");
    command.arg(address).status()
}

/// Écrit un fichier de l'app d'un seul coup (brouillon puis renommage), lisible par ce compte seulement.
pub fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    let draft = path.with_extension("tmp");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    // Sur Windows, %APPDATA% est déjà réservé au compte : pas de droits à restreindre.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&draft)?.write_all(bytes)?;
    fs::rename(&draft, path)
}

/// Sous Windows, l'app n'a pas de console : ses messages vont dans `%APPDATA%\\SpotiRust\\spotirust.log`,
/// que l'on peut demander à quelqu'un dont le son ne marche pas.
#[cfg(all(windows, not(debug_assertions)))]
pub fn log_to_file() {
    use std::os::windows::io::IntoRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Console::{STD_ERROR_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle};

    const LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
    let Some(dir) = data_dir() else { return };
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("spotirust.log");
    if fs::metadata(&path).is_ok_and(|meta| meta.len() > LOG_MAX_BYTES) {
        let _ = fs::rename(&path, dir.join("spotirust.old.log"));
    }
    let Ok(file) = fs::OpenOptions::new().create(true).append(true).open(&path) else { return };
    let Ok(copy) = file.try_clone() else { return };
    // SAFETY: les handles viennent de fichiers ouverts et ne sont plus fermés : ils restent valides jusqu'à la fin du processus.
    unsafe {
        let _ = SetStdHandle(STD_OUTPUT_HANDLE, HANDLE(file.into_raw_handle()));
        let _ = SetStdHandle(STD_ERROR_HANDLE, HANDLE(copy.into_raw_handle()));
    }
    println!("--- démarrage de SpotiRust {} ---", env!("CARGO_PKG_VERSION"));
}
