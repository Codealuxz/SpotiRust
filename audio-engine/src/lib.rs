//! Effets audio temps réel sur le son d'une app.
//!
//! Le son des processus visés est capté (« process tap » Core Audio sur macOS 14.2+, « process loopback »
//! WASAPI sur Windows), traité en mémoire puis rejoué aussitôt sur la sortie par défaut. Rien n'est enregistré.

// Sans capture sous Linux, la chaîne de traitement ne sert pas encore : elle reste compilée pour le jour où elle servira.
#![cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]

pub mod dsp;
mod engine;
#[cfg(target_os = "macos")]
mod hal;
#[cfg(target_os = "macos")]
mod mac;
#[cfg(any(target_os = "macos", windows))]
pub mod outputs;
mod params;
pub mod plugins;
#[cfg(target_os = "macos")]
mod process;
mod transition;
mod turntable;
mod separator;
mod speed;
#[cfg(windows)]
mod win;
#[cfg(not(any(target_os = "macos", windows)))]
mod linux;

use std::error::Error;
use std::fmt;

pub use engine::{Engine, METER_BANDS, SOURCE_GAIN};
pub use plugins::{CompiledEffect, PLUGIN_ABI, PluginError, PluginSpec, PluginValues};
pub use params::{Band, MAX_BANDS, Params, Settings};
#[cfg(target_os = "macos")]
pub use process::{find_audio_pids, list_audio_processes, other_audio_playing};
#[cfg(windows)]
pub use win::{find_audio_pids, other_audio_playing, restore_app_volume};
#[cfg(not(any(target_os = "macos", windows)))]
pub use linux::{find_audio_pids, restore_app_volume};

/// Sur macOS, le tap disparaît avec le processus : il n'y a jamais rien à réparer après un arrêt brutal.
#[cfg(target_os = "macos")]
pub fn restore_app_volume(_app_pid: i32) -> bool {
    true
}
pub use transition::{Tempo, Transition, TransitionKind};
pub use turntable::Spin;
pub use engine::KaraokeStatus;
pub use separator::karaoke_memory;

#[derive(Clone, Debug, PartialEq)]
pub enum EngineError {
    /// L'utilisateur a refusé l'autorisation « enregistrement audio du système ».
    PermissionDenied,
    /// Aucun des PID fournis n'est un processus audio connu de Core Audio.
    NoAudioProcess,
    Unsupported(String),
    #[cfg(target_os = "macos")]
    CoreAudio { call: &'static str, status: i32 },
    #[cfg(windows)]
    Wasapi { call: &'static str, detail: String },
}

impl fmt::Display for EngineError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PermissionDenied => write!(
                formatter,
                "autorisation de capture audio refusée (Réglages Système > Confidentialité et sécurité > \
                 Enregistrement de l'écran et de l'audio système)"
            ),
            Self::NoAudioProcess => write!(formatter, "aucun processus audio à capter : l'app n'a pas encore joué de son"),
            Self::Unsupported(reason) => write!(formatter, "non pris en charge : {reason}"),
            #[cfg(target_os = "macos")]
            Self::CoreAudio { call, status } => {
                write!(formatter, "échec Core Audio pendant « {call} » (code {status}{})", four_char_code(*status))
            }
            #[cfg(windows)]
            Self::Wasapi { call, detail } => write!(formatter, "échec WASAPI pendant « {call} » : {detail}"),
        }
    }
}

impl Error for EngineError {}

#[cfg(target_os = "macos")]
/// Les codes Core Audio sont souvent quatre caractères ASCII (« !obj », « nope »...) : plus parlant qu'un entier.
fn four_char_code(status: i32) -> String {
    let bytes = status.to_be_bytes();
    if bytes.iter().all(|byte| byte.is_ascii_graphic() || *byte == b' ') {
        format!(", « {} »", String::from_utf8_lossy(&bytes))
    } else {
        String::new()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stats {
    pub frames_processed: u64,
    /// Crête d'entrée (son capté) sur la dernière seconde environ, 1.0 = pleine échelle.
    pub input_peak: f32,
    /// Crête de sortie (son traité) sur la dernière seconde environ.
    pub output_peak: f32,
    pub sample_rate: f32,
    /// Retard ajouté par le moteur, en plus de celui de la sortie elle-même (estimation).
    pub added_latency_seconds: f32,
    /// Part du temps réel passée dans le rappel audio (0.01 = 1 % d'un cœur).
    pub processing_load: f32,
    /// Nombre de reconstructions après un changement de sortie par défaut.
    pub rebuilds: u32,
}

#[cfg(target_os = "macos")]
#[derive(Clone, Debug, PartialEq)]
pub struct AudioProcess {
    pub pid: i32,
    pub bundle_id: String,
    pub is_playing: bool,
}
