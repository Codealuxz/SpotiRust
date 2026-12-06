//! Modèle de séparation voix/instruments du karaoké (UVR MDX-Net Inst HQ 3, licence MIT).
//! Trop lourd pour l'app : il est téléchargé à la première activation, puis vérifié avant d'être gardé.

use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use oauth2::reqwest;
use sha2::{Digest, Sha256};

use crate::paths::data_dir;

const MODEL_URL: &str = "https://huggingface.co/seanghay/uvr_models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx";
const MODEL_SHA256: &str = "317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc";
const MODEL_BYTES: u64 = 66_759_214;
const MODEL_FILE: &str = "uvr-inst-hq3.onnx";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

/// Un fichier présent a déjà été vérifié : il n'est renommé à sa place qu'après le contrôle.
pub fn installed() -> Option<PathBuf> {
    let path = data_dir()?.join("models").join(MODEL_FILE);
    path.is_file().then_some(path)
}

fn folder() -> Option<PathBuf> {
    Some(data_dir()?.join("models"))
}

/// Ce que CoreML compile du modèle pour la puce, rangé par macOS dans les caches de l'app.
fn compiled_cache() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/Caches").join(crate::config::KEYCHAIN_SERVICE).join("com.apple.e5rt.e5bundlecache"))
}

fn size_of(path: &std::path::Path) -> u64 {
    let Ok(meta) = fs::metadata(path) else { return 0 };
    if meta.is_file() {
        return meta.len();
    }
    fs::read_dir(path).map_or(0, |entries| entries.flatten().map(|entry| size_of(&entry.path())).sum())
}

/// Place prise par le modèle et ses versions compilées.
pub fn disk_size() -> u64 {
    folder().map_or(0, |path| size_of(&path)) + compiled_cache().map_or(0, |path| size_of(&path))
}

#[cfg(target_os = "macos")]
pub fn compiled_size() -> u64 {
    compiled_cache().map_or(0, |path| size_of(&path))
}

pub fn remove() {
    for path in [folder(), compiled_cache()].into_iter().flatten() {
        if let Err(error) = fs::remove_dir_all(&path)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("[karaoké] suppression du modèle incomplète : {error}");
        }
    }
}

pub fn download(progress: impl Fn(f32)) -> Result<PathBuf, String> {
    let folder = data_dir().ok_or("dossier de l'app introuvable")?.join("models");
    fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let target = folder.join(MODEL_FILE);
    let draft = folder.join(format!("{MODEL_FILE}.part"));

    let http = reqwest::blocking::ClientBuilder::new()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(DOWNLOAD_TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;
    let mut response = http.get(MODEL_URL).send().and_then(reqwest::blocking::Response::error_for_status).map_err(|error| error.to_string())?;
    let total = response.content_length().unwrap_or(MODEL_BYTES).max(1);
    let mut file = fs::File::create(&draft).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut received = 0u64;
    let mut reported = Instant::now();
    loop {
        let read = response.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        file.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
        received += read as u64;
        if reported.elapsed() >= PROGRESS_EVERY {
            reported = Instant::now();
            progress((received as f32 / total as f32).min(1.0));
        }
    }
    file.sync_all().map_err(|error| error.to_string())?;
    drop(file);

    let digest: String = hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect();
    if digest != MODEL_SHA256 {
        let _ = fs::remove_file(&draft);
        return Err(format!("empreinte inattendue ({received} octets reçus)"));
    }
    fs::rename(&draft, &target).map_err(|error| error.to_string())?;
    progress(1.0);
    Ok(target)
}
