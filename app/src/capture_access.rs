//! Autorisation macOS de capter le son de l'app (« Enregistrement de l'écran et de l'audio système »).
//! macOS n'expose pas d'API publique pour la lire : on passe par TCC, chargé à la volée. Sans lui, on suppose
//! « inconnu » et la détection du silence prend le relais.

use std::ffi::{CStr, c_char, c_int, c_void};
use std::process::Command;
use std::sync::OnceLock;

use objc2::rc::Retained;
use objc2_foundation::NSString;

const BUNDLE_ID: &str = "fr.codealuxz.spotirust";
const TCC_PATH: &CStr = c"/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC";
const PREFLIGHT_SYMBOL: &CStr = c"TCCAccessPreflight";
const SERVICE: &str = "kTCCServiceAudioCapture";
const TCCUTIL_PATH: &str = "/usr/bin/tccutil";
const TCCUTIL_SERVICE: &str = "AudioCapture";
const SETTINGS_PANE: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture";
const GRANTED: c_int = 0;
const DENIED: c_int = 1;

type Preflight = unsafe extern "C" fn(*const c_void, *const c_void) -> c_int;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Access {
    Granted,
    Denied,
    Unknown,
}

struct Tcc {
    preflight: Preflight,
    service: Retained<NSString>,
}

// La chaîne n'est jamais modifiée et TCC la lit seulement : la partager entre fils est sans risque.
unsafe impl Send for Tcc {}
unsafe impl Sync for Tcc {}

fn tcc() -> Option<&'static Tcc> {
    static TCC: OnceLock<Option<Tcc>> = OnceLock::new();
    TCC.get_or_init(|| {
        let handle = unsafe { libc::dlopen(TCC_PATH.as_ptr(), libc::RTLD_LAZY) };
        if handle.is_null() {
            return None;
        }
        let symbol = unsafe { libc::dlsym(handle, PREFLIGHT_SYMBOL.as_ptr().cast::<c_char>()) };
        if symbol.is_null() {
            return None;
        }
        let preflight = unsafe { std::mem::transmute::<*mut c_void, Preflight>(symbol) };
        Some(Tcc { preflight, service: NSString::from_str(SERVICE) })
    })
    .as_ref()
}

pub fn access() -> Access {
    let Some(tcc) = tcc() else { return Access::Unknown };
    let service = Retained::as_ptr(&tcc.service).cast::<c_void>();
    match unsafe { (tcc.preflight)(service, std::ptr::null()) } {
        GRANTED => Access::Granted,
        DENIED => Access::Denied,
        _ => Access::Unknown,
    }
}

/// Efface la réponse donnée à macOS pour cette app : la prochaine capture repose la question.
/// Si l'effacement échoue, on ouvre le bon panneau des Réglages Système.
pub fn ask_again() {
    let reset = Command::new(TCCUTIL_PATH).args(["reset", TCCUTIL_SERVICE, BUNDLE_ID]).status();
    match reset {
        Ok(status) if status.success() => println!("[fx] autorisation de capture effacée, macOS va la redemander"),
        other => {
            eprintln!("[fx] effacement de l'autorisation impossible ({other:?}), ouverture des Réglages");
            open_settings();
        }
    }
}

pub fn open_settings() {
    if let Err(error) = crate::paths::open_in_browser(SETTINGS_PANE) {
        eprintln!("[fx] Réglages Système : {error}");
    }
}
