//! Repérage des processus qui rendent le son d'une app.
//!
//! WebKit joue les médias dans un service XPC (`com.apple.WebKit.GPU`) lancé par launchd : il n'est
//! pas un enfant de l'app. macOS sait pourtant de quelle app il dépend (c'est ce « processus
//! responsable » qui reçoit ses autorisations), et c'est ce lien qui est utilisé en priorité.

use std::ffi::c_int;
use std::mem::{self, MaybeUninit};

use crate::hal::{self, ProcessObject};
use crate::{AudioProcess, EngineError};

const WEBKIT_HELPER_PREFIX: &str = "com.apple.WebKit.";

type ResponsiblePid = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;

struct Launch {
    parent: i32,
    started_micros: u64,
}

fn launch(pid: i32) -> Option<Launch> {
    let mut info = MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = size_of::<libc::proc_bsdinfo>() as c_int;
    // SAFETY: `info` offre exactement `size` octets ; le noyau n'écrit pas au-delà.
    let written = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), size) };
    if written != size {
        return None;
    }
    // SAFETY: le noyau vient de remplir la structure, composée uniquement d'entiers.
    let info = unsafe { info.assume_init() };
    Some(Launch { parent: info.pbi_ppid as i32, started_micros: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec })
}

/// Processus auquel macOS attribue les autorisations de `pid`. La fonction n'a pas d'en-tête public :
/// elle est cherchée à l'exécution, et son absence ramène simplement aux autres critères.
fn responsible_pid(pid: i32) -> Option<i32> {
    // SAFETY: nom de symbole valide ; `dlsym` ne fait que consulter les bibliothèques chargées.
    let symbol = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"responsibility_get_pid_responsible_for_pid".as_ptr()) };
    if symbol.is_null() {
        return None;
    }
    // SAFETY: la fonction prend un pid_t et renvoie un pid_t (négatif en cas d'échec).
    let responsible = unsafe { mem::transmute::<*mut libc::c_void, ResponsiblePid>(symbol)(pid) };
    (responsible > 0).then_some(responsible)
}

/// Processus connus de Core Audio (ceux qui ont ouvert une entrée ou une sortie audio).
pub fn list_audio_processes() -> Result<Vec<AudioProcess>, EngineError> {
    let describe = |process: ProcessObject| AudioProcess { pid: process.pid, bundle_id: process.bundle_id, is_playing: process.is_playing };
    Ok(hal::audio_processes()?.into_iter().map(describe).collect())
}

// Services du système toujours ouverts sur la sortie, sans son à eux.
const SYSTEM_AUDIO_PREFIXES: [&str; 2] = ["com.apple.audio.", "com.apple.coreaudio"];

/// Autres processus dont la sortie ou le micro tourne (PID, identifiant, sortie active, micro actif), hors l'app `app_pid`
/// et ses services WebKit. Une sortie ouverte n'est pas forcément audible : certaines apps la gardent ouverte en silence.
/// `None` si Core Audio ne sait pas répondre (macOS avant 14.4).
pub fn other_audio_playing(app_pid: i32) -> Option<Vec<(i32, String, bool, bool)>> {
    let processes = hal::audio_processes().ok()?;
    let mut own = find_audio_pids(app_pid);
    own.extend([app_pid, std::process::id() as i32]);
    Some(
        processes
            .into_iter()
            .filter(|process| (process.is_playing || process.is_recording) && process.pid > 1 && !own.contains(&process.pid))
            .filter(|process| !SYSTEM_AUDIO_PREFIXES.iter().any(|prefix| process.bundle_id.starts_with(prefix)))
            .map(|process| (process.pid, process.bundle_id, process.is_playing, process.is_recording))
            .collect(),
    )
}

/// PID des processus qui rendent le son de l'app `app_pid` : l'app elle-même (sauf si c'est elle qui héberge
/// le moteur), ses enfants, et les services (WebKit) dont elle est responsable. Vide si rien n'est trouvé ou si Core Audio ne répond pas.
pub fn find_audio_pids(app_pid: i32) -> Vec<i32> {
    let Ok(processes) = hal::audio_processes() else {
        return Vec::new();
    };
    let app_launch = launch(app_pid);
    let app_responsible = responsible_pid(app_pid);
    // Le processus qui héberge le moteur rejoue le son traité : le capter couperait sa propre sortie.
    let engine_pid = std::process::id() as i32;

    let belongs_to_app = |process: &ProcessObject| {
        if process.pid == engine_pid {
            return false;
        }
        if process.pid == app_pid {
            return true;
        }
        let process_launch = launch(process.pid);
        let process_responsible = responsible_pid(process.pid);
        if process_launch.as_ref().is_some_and(|launch| launch.parent == app_pid) || process_responsible == Some(app_pid) {
            return true;
        }
        // Lancée depuis un terminal, l'app n'est pas son propre responsable : ses services WebKit héritent
        // du même responsable qu'elle. On retient alors ceux qui ont démarré après elle.
        let app_is_its_own_responsible = app_responsible == Some(app_pid);
        let started_after_app = matches!((&process_launch, &app_launch), (Some(process), Some(app)) if process.started_micros >= app.started_micros);
        !app_is_its_own_responsible
            && process.bundle_id.starts_with(WEBKIT_HELPER_PREFIX)
            && process_responsible == app_responsible
            && started_after_app
    };
    processes.iter().filter(|process| belongs_to_app(process)).map(|process| process.pid).collect()
}
