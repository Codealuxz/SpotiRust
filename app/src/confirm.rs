//! Confirmation affichée par le système, hors de la page : un script de plugin ne peut ni la voir, ni la valider.

use std::sync::Mutex;

/// Une question à la fois : une page qui insiste est refusée au lieu d'empiler les fenêtres.
static ASKING: Mutex<()> = Mutex::new(());

/// Bloque le fil appelant jusqu'à la réponse : ne jamais l'appeler depuis celui de l'interface.
pub fn ask(title: &str, message: &str, accept: &str) -> bool {
    let Ok(_asking) = ASKING.try_lock() else { return false };
    show(title, message, accept)
}

#[cfg(target_os = "macos")]
fn show(title: &str, message: &str, accept: &str) -> bool {
    use objc2_core_foundation::{CFString, CFUserNotification};

    const WAIT_SECONDS: f64 = 120.0;
    const CAUTION: usize = 2;
    const RESPONSE_MASK: usize = 3;
    const ALTERNATE: usize = 1;
    let mut response = 0;
    // « Annuler » est le bouton par défaut : la touche Entrée ne donne rien.
    let failed = unsafe {
        CFUserNotification::display_alert(
            WAIT_SECONDS,
            CAUTION,
            None,
            None,
            None,
            Some(&CFString::from_str(title)),
            Some(&CFString::from_str(message)),
            Some(&CFString::from_str("Annuler")),
            Some(&CFString::from_str(accept)),
            None,
            &mut response,
        )
    };
    failed == 0 && response & RESPONSE_MASK == ALTERNATE
}

#[cfg(windows)]
fn show(title: &str, message: &str, _accept: &str) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_SETFOREGROUND, MB_YESNO, MessageBoxW};
    use windows::core::HSTRING;

    let answer = unsafe { MessageBoxW(None, &HSTRING::from(message), &HSTRING::from(title), MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND) };
    answer == IDYES
}

/// Sous Linux, la page pose elle-même la question.
#[cfg(not(any(target_os = "macos", windows)))]
fn show(_title: &str, _message: &str, _accept: &str) -> bool {
    true
}

#[cfg(test)]
mod tests {
    // cargo test confirm -- --ignored : à fermer par « Annuler ».
    #[test]
    #[ignore = "ouvre une fenêtre et attend une réponse"]
    fn a_second_question_is_refused_while_one_is_open() {
        let first = std::thread::spawn(|| super::ask("Test SpotiRust", "Clique sur Annuler, ou laisse-la se fermer.", "Copier"));
        std::thread::sleep(std::time::Duration::from_secs(1));
        assert!(!super::ask("Deuxième", "Ne doit jamais s'afficher.", "Copier"));
        println!("deuxième refusée");
        assert!(!first.join().unwrap());
    }
}
