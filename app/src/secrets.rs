//! Jeton de session gardé par le système : trousseau sur macOS, Gestionnaire d'identification sur Windows,
//! Secret Service (GNOME Trousseau, KWallet) sous Linux.

use crate::config::KEYCHAIN_SERVICE;

#[cfg(target_os = "macos")]
mod store {
    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

    const ITEM_NOT_FOUND: i32 = -25300;

    pub fn load(service: &str, account: &str) -> Result<Option<String>, String> {
        match get_generic_password(service, account) {
            Ok(bytes) => Ok(String::from_utf8(bytes).ok()),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    pub fn save(service: &str, account: &str, secret: &str) -> Result<(), String> {
        set_generic_password(service, account, secret.as_bytes()).map_err(|error| error.to_string())
    }

    pub fn forget(service: &str, account: &str) -> Result<(), String> {
        match delete_generic_password(service, account) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(any(windows, target_os = "linux"))]
mod store {
    use std::sync::Once;

    use keyring_core::{Entry, Error};

    fn entry(service: &str, account: &str) -> Result<Entry, String> {
        static READY: Once = Once::new();
        #[cfg(windows)]
        let native = windows_native_keyring_store::Store::new;
        #[cfg(target_os = "linux")]
        let native = zbus_secret_service_keyring_store::Store::new;
        READY.call_once(|| match native() {
            Ok(store) => keyring_core::set_default_store(store),
            Err(error) => eprintln!("[secrets] magasin d'identifiants indisponible : {error}"),
        });
        Entry::new(service, account).map_err(|error| error.to_string())
    }

    pub fn load(service: &str, account: &str) -> Result<Option<String>, String> {
        match entry(service, account)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    pub fn save(service: &str, account: &str, secret: &str) -> Result<(), String> {
        entry(service, account)?.set_password(secret).map_err(|error| error.to_string())
    }

    pub fn forget(service: &str, account: &str) -> Result<(), String> {
        match entry(service, account)?.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

pub fn load(account: &str) -> Option<String> {
    store::load(KEYCHAIN_SERVICE, account).unwrap_or_else(|error| {
        eprintln!("[secrets] lecture impossible : {error}");
        None
    })
}

pub fn save(account: &str, secret: &str) {
    if let Err(error) = store::save(KEYCHAIN_SERVICE, account, secret) {
        eprintln!("[secrets] écriture impossible : {error}");
    }
}

pub fn forget(account: &str) {
    if let Err(error) = store::forget(KEYCHAIN_SERVICE, account) {
        eprintln!("[secrets] suppression impossible : {error}");
    }
}
