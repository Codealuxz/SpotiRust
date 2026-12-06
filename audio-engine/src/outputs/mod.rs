//! Sorties audio (haut-parleurs, AirPods, casque, câble), choix de la sortie par défaut et volume système de celle-ci.
//! Le moteur d'effets suit déjà la sortie par défaut : la changer ici déplace aussi le son traité.

#[cfg(target_os = "macos")]
mod mac;
#[cfg(windows)]
mod win;

#[cfg(target_os = "macos")]
pub use mac::{output_devices, output_volume, set_default_output};
#[cfg(windows)]
pub use win::{output_devices, output_volume, set_default_output};

// Indices tirés des noms que donnent les fabricants : sans eux, le type d'un appareil Bluetooth ou USB reste inconnu.
const HEADPHONE_HINTS: [&str; 11] = ["airpods max", "headphone", "casque", "wh-", "qc", "quietcomfort", "studio", "solo", "momentum", "over-ear", "headset"];
const EARBUD_HINTS: [&str; 9] = ["airpods", "buds", "earbud", "ear (", "ear(", "wf-", "earphone", "écouteur", "beats fit"];
const SPEAKER_HINTS: [&str; 7] = ["speaker", "enceinte", "homepod", "soundlink", "jbl", "boom", "sonos"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutputKind {
    Computer,
    Headphones,
    Earbuds,
    Speaker,
    Display,
    Wired,
}

impl OutputKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Computer => "computer",
            Self::Headphones => "headphones",
            Self::Earbuds => "earbuds",
            Self::Speaker => "speaker",
            Self::Display => "display",
            Self::Wired => "wired",
        }
    }
}

#[derive(Clone, Debug)]
pub struct OutputDevice {
    pub uid: String,
    pub name: String,
    pub kind: OutputKind,
    pub current: bool,
}

fn has(lower: &str, hints: &[&str]) -> bool {
    hints.iter().any(|hint| lower.contains(hint))
}

/// Casque ou écouteurs d'après le nom en minuscules. « AirPods Max » doit passer avant « AirPods ».
pub(crate) fn personal_kind(lower: &str) -> Option<OutputKind> {
    if has(lower, &HEADPHONE_HINTS) {
        Some(OutputKind::Headphones)
    } else if has(lower, &EARBUD_HINTS) {
        Some(OutputKind::Earbuds)
    } else {
        None
    }
}

pub(crate) fn sounds_like_speaker(lower: &str) -> bool {
    has(lower, &SPEAKER_HINTS)
}
