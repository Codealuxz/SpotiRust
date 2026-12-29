//! Jeton de session gardé par le système : trousseau sur macOS, Gestionnaire d'identification sur Windows,
//! Secret Service (GNOME Trousseau, KWallet) sous Linux.

use crate::config::KEYCHAIN_SERVICE;

/// macOS demande l'autorisation pour chaque élément du trousseau : tous les secrets tiennent donc dans un seul,
/// lu une fois par lancement. Les éléments séparés des versions précédentes y sont déplacés à leur première lecture.
#[cfg(target_os = "macos")]
mod store {
    use std::collections::{BTreeMap, BTreeSet};
    use std::sync::Mutex;

    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

    const ITEM_NOT_FOUND: i32 = -25300;
    const VAULT_ACCOUNT: &str = "session-vault";

    static VAULT: Mutex<Vault> = Mutex::new(Vault::new());

    enum Content {
        Closed,
        /// Accès refusé : plus aucune question avant une nouvelle connexion ou le prochain lancement.
        Refused(String),
        Open(BTreeMap<String, String>),
    }

    pub struct Vault {
        content: Content,
        /// Anciens éléments dont la lecture a été refusée, pour ne pas reposer la question à chaque demande.
        refused: BTreeSet<String>,
    }

    fn read(service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
        match get_generic_password(service, account) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn delete(service: &str, account: &str) -> Result<(), String> {
        match delete_generic_password(service, account) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }

    fn write(service: &str, secrets: &BTreeMap<String, String>) -> Result<(), String> {
        let bytes = serde_json::to_vec(secrets).map_err(|error| error.to_string())?;
        set_generic_password(service, VAULT_ACCOUNT, &bytes).map_err(|error| error.to_string())
    }

    impl Vault {
        pub const fn new() -> Self {
            Self { content: Content::Closed, refused: BTreeSet::new() }
        }

        /// Un coffre illisible n'est jamais remplacé par un coffre vide : il contient peut-être d'autres sessions.
        fn open(&mut self, service: &str) -> Result<&mut BTreeMap<String, String>, String> {
            if matches!(self.content, Content::Closed) {
                let opened = read(service, VAULT_ACCOUNT).and_then(|bytes| match bytes {
                    Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| "coffre illisible".to_string()),
                    None => Ok(BTreeMap::new()),
                });
                self.content = match opened {
                    Ok(secrets) => Content::Open(secrets),
                    Err(error) => Content::Refused(error),
                };
            }
            match &mut self.content {
                Content::Open(secrets) => Ok(secrets),
                Content::Refused(error) => Err(error.clone()),
                Content::Closed => Err("coffre fermé".into()),
            }
        }

        fn retry(&mut self) {
            if matches!(self.content, Content::Refused(_)) {
                self.content = Content::Closed;
            }
        }

        pub fn load(&mut self, service: &str, account: &str) -> Result<Option<String>, String> {
            if let Some(secret) = self.open(service)?.get(account) {
                return Ok(Some(secret.clone()));
            }
            if self.refused.contains(account) {
                return Ok(None);
            }
            let old = match read(service, account) {
                Ok(old) => old.and_then(|bytes| String::from_utf8(bytes).ok()),
                Err(error) => {
                    self.refused.insert(account.to_string());
                    return Err(error);
                }
            };
            if let Some(secret) = &old {
                let secrets = self.open(service)?;
                secrets.insert(account.to_string(), secret.clone());
                // L'ancien élément ne part qu'une fois le secret bien rangé dans le coffre.
                if let Err(error) = write(service, secrets).and_then(|()| delete(service, account)) {
                    eprintln!("[secrets] {account} non déplacé : {error}");
                }
            }
            Ok(old)
        }

        pub fn save(&mut self, service: &str, account: &str, secret: &str) -> Result<(), String> {
            self.retry();
            let secrets = self.open(service)?;
            secrets.insert(account.to_string(), secret.to_string());
            write(service, secrets)?;
            self.refused.remove(account);
            delete(service, account)
        }

        pub fn forget(&mut self, service: &str, account: &str) -> Result<(), String> {
            self.retry();
            // L'ancien élément d'abord : resté en place, il ferait revenir la session effacée.
            let old = delete(service, account);
            let secrets = self.open(service)?;
            if secrets.remove(account).is_some() {
                write(service, secrets)?;
            }
            old
        }
    }

    fn vault() -> std::sync::MutexGuard<'static, Vault> {
        VAULT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn load(service: &str, account: &str) -> Result<Option<String>, String> {
        vault().load(service, account)
    }

    pub fn save(service: &str, account: &str, secret: &str) -> Result<(), String> {
        vault().save(service, account, secret)
    }

    pub fn forget(service: &str, account: &str) -> Result<(), String> {
        vault().forget(service, account)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        struct Cleanup(String);

        impl Drop for Cleanup {
            fn drop(&mut self) {
                for account in [VAULT_ACCOUNT, "a", "b"] {
                    let _ = delete(&self.0, account);
                }
            }
        }

        #[test]
        fn separate_items_move_into_the_vault() {
            let service = format!("fr.codealuxz.spotirust.test-{}", std::process::id());
            let _cleanup = Cleanup(service.clone());
            for account in ["a", "b"] {
                set_generic_password(&service, account, account.to_uppercase().as_bytes()).unwrap();
            }
            let mut vault = Vault::new();
            assert_eq!(vault.load(&service, "a").unwrap().as_deref(), Some("A"));
            assert_eq!(read(&service, "a").unwrap(), None);
            // Pas encore lu : l'ancien élément reste à sa place.
            assert!(read(&service, "b").unwrap().is_some());

            let mut relaunched = Vault::new();
            assert_eq!(relaunched.load(&service, "a").unwrap().as_deref(), Some("A"));
            assert_eq!(relaunched.load(&service, "b").unwrap().as_deref(), Some("B"));
            relaunched.save(&service, "a", "neuf").unwrap();
            relaunched.forget(&service, "b").unwrap();

            let mut again = Vault::new();
            assert_eq!(again.load(&service, "a").unwrap().as_deref(), Some("neuf"));
            assert_eq!(again.load(&service, "b").unwrap(), None);
        }

        #[test]
        fn an_unreadable_vault_is_never_overwritten() {
            let service = format!("fr.codealuxz.spotirust.test-broken-{}", std::process::id());
            let _cleanup = Cleanup(service.clone());
            set_generic_password(&service, VAULT_ACCOUNT, b"pas du json").unwrap();
            let mut vault = Vault::new();
            assert!(vault.load(&service, "a").is_err());
            assert!(vault.save(&service, "a", "neuf").is_err());
            assert_eq!(read(&service, VAULT_ACCOUNT).unwrap().as_deref(), Some(&b"pas du json"[..]));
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
