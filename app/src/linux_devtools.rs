//! Linux : Chrome n'a pas d'équivalent au script injecté dans tous les cadres de WebKit et WebView2. Le lecteur du
//! SDK vit dans un cadre d'une autre origine : sans `frame.js` dedans, la vitesse de lecture ne peut pas être réglée.
//!
//! Le script y est posé par le protocole DevTools, sur le canal privé `--remote-debugging-pipe` (descripteurs 3 et 4
//! du processus Chrome) : aucun port n'est ouvert, rien d'autre sur la machine ne peut piloter ce navigateur.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::Command;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;

use serde_json::{Value, json};

const COMMANDS_FD: i32 = 3;
const EVENTS_FD: i32 = 4;
/// Types de cibles dont le document reçoit le script ; les autres (workers) sont seulement relancés.
const DOCUMENT_TARGETS: [&str; 2] = ["page", "iframe"];

pub struct DevTools {
    commands: File,
    events: File,
    /// Les extrémités données à Chrome : gardées jusqu'à son lancement, puis refermées ici.
    chrome_side: (OwnedFd, OwnedFd),
}

fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0; 2];
    // SAFETY: `fds` a la place des deux descripteurs ; O_CLOEXEC les garde hors des autres processus lancés.
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: descripteurs neufs, possédés par personne d'autre.
    Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

/// Branche le canal DevTools sur `command` ; à appeler avant de lancer Chrome.
pub fn prepare(command: &mut Command) -> io::Result<DevTools> {
    let (chrome_reads, we_write) = pipe()?;
    let (we_read, chrome_writes) = pipe()?;
    let (from, to) = (chrome_reads.as_raw_fd(), chrome_writes.as_raw_fd());
    command.arg("--remote-debugging-pipe");
    // SAFETY: n'appelle que dup et dup2, sûrs entre fork et exec. Passer par dup évite le cas où un descripteur
    // serait déjà le 3 ou le 4 : dup2 sur lui-même garderait O_CLOEXEC et Chrome ne le recevrait pas.
    unsafe {
        command.pre_exec(move || {
            let (commands, events) = (libc::dup(from), libc::dup(to));
            if commands < 0 || events < 0 || libc::dup2(commands, COMMANDS_FD) < 0 || libc::dup2(events, EVENTS_FD) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(DevTools { commands: File::from(we_write), events: File::from(we_read), chrome_side: (chrome_reads, chrome_writes) })
}

struct Channel {
    commands: Mutex<File>,
    next_id: AtomicU64,
}

impl Channel {
    fn send(&self, session: Option<&str>, method: &str, params: Value) {
        let mut message = json!({ "id": self.next_id.fetch_add(1, Ordering::Relaxed), "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        let mut bytes = message.to_string().into_bytes();
        bytes.push(0);
        let mut commands = self.commands.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Err(error) = commands.write_all(&bytes) {
            eprintln!("[app] DevTools : {error}");
        }
    }

    /// Une cible vient d'apparaître, en pause : le script est posé, ses propres cadres seront suivis, puis elle repart.
    fn adopt(&self, session: &str, kind: &str, script: &str) {
        if DOCUMENT_TARGETS.contains(&kind) {
            // Sans Page.enable, le script n'est pas posé dans un cadre d'une autre origine (vérifié sur Chromium).
            self.send(Some(session), "Page.enable", json!({}));
            self.send(Some(session), "Page.addScriptToEvaluateOnNewDocument", json!({ "source": script }));
            self.send(Some(session), "Target.setAutoAttach", json!({ "autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true }));
        }
        // Toujours, même pour une cible inconnue : sinon elle resterait figée.
        self.send(Some(session), "Runtime.runIfWaitingForDebugger", json!({}));
    }
}

impl DevTools {
    /// Pose `frame.js` dans chaque cadre de chaque page, dès sa création. À appeler une fois Chrome lancé.
    pub fn inject_into_frames(self, script: String) {
        drop(self.chrome_side);
        let channel = Channel { commands: Mutex::new(self.commands), next_id: AtomicU64::new(1) };
        channel.send(None, "Target.setAutoAttach", json!({ "autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true }));
        let events = self.events;
        let spawned = thread::Builder::new().name("devtools".into()).spawn(move || {
            let mut reader = BufReader::new(events);
            let mut message = Vec::new();
            loop {
                message.clear();
                match reader.read_until(0, &mut message) {
                    // Chrome fermé : le canal aussi.
                    Ok(0) | Err(_) => return,
                    Ok(_) => {}
                }
                if message.last() == Some(&0) {
                    message.pop();
                }
                let Ok(event) = serde_json::from_slice::<Value>(&message) else { continue };
                if event["method"] != "Target.attachedToTarget" {
                    continue;
                }
                let params = &event["params"];
                if let Some(session) = params["sessionId"].as_str() {
                    channel.adopt(session, params["targetInfo"]["type"].as_str().unwrap_or_default(), &script);
                }
            }
        });
        if let Err(error) = spawned {
            eprintln!("[app] DevTools : fil non lancé ({error})");
        }
    }
}
