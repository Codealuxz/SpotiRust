//! Petites données de l'interface gardées sur le disque plutôt que dans le stockage de la vue web,
//! trop étroit pour les sauvegardes de playlists : un fichier JSON par clé.

use std::fs;
use std::path::PathBuf;

use serde_json::Value;

const FOLDER: &str = "store";
const KEY_LIMIT: usize = 80;
const VALUE_LIMIT: usize = 8 * 1024 * 1024;
const EXPORT_NAME_LIMIT: usize = 120;
const EXPORT_LIMIT: usize = 16 * 1024 * 1024;

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= KEY_LIMIT && key.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn path_of(key: &str) -> Option<PathBuf> {
    valid_key(key).then(|| crate::paths::data_dir().map(|dir| dir.join(FOLDER).join(format!("{key}.json")))).flatten()
}

pub fn get(key: &str) -> Value {
    path_of(key)
        .and_then(|path| fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null)
}

pub fn put(key: &str, value: &Value) {
    let Some(path) = path_of(key) else {
        eprintln!("[store] clé refusée");
        return;
    };
    let result = match value {
        Value::Null => fs::remove_file(&path).or_else(|error| if error.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(error) }),
        _ => {
            let bytes = value.to_string().into_bytes();
            if bytes.len() > VALUE_LIMIT {
                eprintln!("[store] valeur trop grosse, non gardée");
                return;
            }
            crate::paths::write_private(&path, &bytes)
        }
    };
    if let Err(error) = result {
        eprintln!("[store] écriture impossible : {error}");
    }
}

/// Le nom vient de l'interface : seuls lettres, chiffres, espaces et quelques signes passent, jamais un chemin.
fn clean_name(name: &str, extension: &str) -> String {
    let base: String = name
        .chars()
        .map(|character| if character.is_alphanumeric() || " -_().".contains(character) { character } else { '_' })
        .take(EXPORT_NAME_LIMIT)
        .collect();
    let base = base.trim().trim_matches('.');
    format!("{}.{extension}", if base.is_empty() { "export" } else { base })
}

fn downloads_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME");
    home.map(|home| PathBuf::from(home).join("Downloads"))
}

/// Écrit un export dans Téléchargements sans écraser un fichier existant, puis le montre dans le Finder ou l'Explorateur.
pub fn export(name: &str, extension: &str, content: &str) -> Result<String, String> {
    if !["csv", "txt", "json"].contains(&extension) {
        return Err("format refusé".into());
    }
    if content.len() > EXPORT_LIMIT {
        return Err("export trop gros".into());
    }
    let folder = downloads_dir().ok_or("dossier Téléchargements introuvable")?;
    let file = clean_name(name, extension);
    let mut path = folder.join(&file);
    let stem = file.trim_end_matches(&format!(".{extension}")).to_string();
    let mut copy = 2;
    while path.exists() {
        path = folder.join(format!("{stem} ({copy}).{extension}"));
        copy += 1;
    }
    fs::write(&path, content).map_err(|error| error.to_string())?;
    reveal(&path);
    Ok(path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default())
}

fn reveal(path: &std::path::Path) {
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg("-R").arg(path).status();
    #[cfg(windows)]
    let status = std::process::Command::new("explorer").arg(format!("/select,{}", path.display())).status();
    #[cfg(not(any(target_os = "macos", windows)))]
    let status = std::process::Command::new("xdg-open").arg(path.parent().unwrap_or(path)).status();
    if let Err(error) = status {
        eprintln!("[store] fichier non montré : {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_paths() {
        assert!(!valid_key("../x"));
        assert!(!valid_key("a/b"));
        assert!(valid_key("snapshots-abc_1"));
        assert_eq!(clean_name("../../etc/passwd", "csv"), "_.._etc_passwd.csv");
        assert_eq!(clean_name("Ma playlist", "csv"), "Ma playlist.csv");
    }
}
