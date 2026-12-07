//! Raccourci sur le bureau Windows pour la version portable. Créé au premier lancement seulement : supprimé par
//! l'utilisateur, il ne revient pas. S'il existe encore, il est repointé vers l'exécutable actuel (dossier déplacé).
//! Installée, l'app laisse faire l'installeur, qui demande s'il faut un raccourci.

use std::path::{Path, PathBuf};

use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile};
use windows::Win32::UI::Shell::{FOLDERID_Desktop, IShellLinkW, KF_FLAG_DEFAULT, SHGetKnownFolderPath, ShellLink};
use windows::core::{HSTRING, Interface};

use crate::config::APP_NAME;
use crate::paths;

const MARKER: &str = "desktop-shortcut";
/// Désinstalleur posé par Inno Setup à côté de l'exe : sa présence signale la version installée.
const UNINSTALLER: &str = "unins000.exe";
const DESCRIPTION: &str = "Lecteur Spotify léger";

fn desktop() -> Option<PathBuf> {
    let raw = unsafe { SHGetKnownFolderPath(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None) }.ok()?;
    let path = unsafe { raw.to_string() }.ok().map(PathBuf::from);
    unsafe { CoTaskMemFree(Some(raw.0.cast())) };
    path
}

fn write_link(link: &Path, target: &Path) -> windows::core::Result<()> {
    let shell: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)? };
    unsafe {
        shell.SetPath(&HSTRING::from(target.as_os_str()))?;
        if let Some(folder) = target.parent() {
            shell.SetWorkingDirectory(&HSTRING::from(folder.as_os_str()))?;
        }
        shell.SetIconLocation(&HSTRING::from(target.as_os_str()), 0)?;
        shell.SetDescription(&HSTRING::from(DESCRIPTION))?;
        shell.cast::<IPersistFile>()?.Save(&HSTRING::from(link.as_os_str()), true)
    }
}

fn ensure() -> Result<(), String> {
    let target = std::env::current_exe().map_err(|e| e.to_string())?;
    if target.parent().is_some_and(|folder| folder.join(UNINSTALLER).exists()) {
        return Ok(());
    }
    let desktop = desktop().ok_or("bureau introuvable")?;
    let link = desktop.join(format!("{APP_NAME}.lnk"));
    let marker = paths::data_dir().ok_or("dossier de l'app introuvable")?.join(MARKER);
    let first = !marker.exists();
    if !first && !link.exists() {
        return Ok(());
    }
    write_link(&link, &target).map_err(|e| e.to_string())?;
    if first {
        paths::write_private(&marker, b"1").map_err(|e| e.to_string())?;
        println!("[app] raccourci posé sur le bureau");
    }
    Ok(())
}

/// COM demande son propre fil : le raccourci est posé à côté, sans retarder l'ouverture de la fenêtre.
pub fn spawn() {
    std::thread::spawn(|| {
        let ready = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        if let Err(error) = ensure() {
            eprintln!("[app] raccourci du bureau : {error}");
        }
        if ready {
            unsafe { CoUninitialize() };
        }
    });
}
