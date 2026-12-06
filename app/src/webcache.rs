//! Cache de la vue web (pochettes, scripts du lecteur) vidé à la demande, par WebKit lui-même :
//! effacer ses fichiers pendant qu'il tourne casserait des chargements en cours.

use block2::RcBlock;
use objc2::MainThreadMarker;
use objc2_foundation::{NSDate, NSSet, NSString};
use objc2_web_kit::{WKWebsiteDataStore, WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache};

/// Doit être appelé depuis le fil principal ; `done` est rappelé une fois le cache vidé.
pub fn clear(done: impl Fn() + 'static) -> bool {
    let Some(main_thread) = MainThreadMarker::new() else { return false };
    // SAFETY: appels WebKit depuis le fil principal, avec des constantes du framework.
    unsafe {
        let store = WKWebsiteDataStore::defaultDataStore(main_thread);
        let kinds: [&NSString; 2] = [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache];
        let kinds = NSSet::from_slice(&kinds);
        let since = NSDate::distantPast();
        let finished = RcBlock::new(move || done());
        store.removeDataOfTypes_modifiedSince_completionHandler(&kinds, &since, &finished);
    }
    true
}
