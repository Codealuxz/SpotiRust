//! Sorties audio du Mac (haut-parleurs, AirPods, casque, câble) et choix de la sortie par défaut.
//! Le moteur d'effets suit déjà la sortie par défaut : la changer ici déplace aussi le son traité.

use std::ffi::c_void;
use std::ptr::{self, NonNull};

use objc2_core_audio::{
    AudioObjectID, AudioObjectSetPropertyData, kAudioDevicePropertyDataSource, kAudioDevicePropertyDeviceUID,
    kAudioDevicePropertyIsHidden, kAudioDevicePropertyStreams, kAudioDevicePropertyTransportType,
    kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDevices, kAudioHardwarePropertyTranslateUIDToDevice,
    kAudioObjectPropertyName, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyScopeOutput, kAudioObjectUnknown,
};
use objc2_core_foundation::{CFRetained, CFString};

use crate::EngineError;
use crate::hal::{self, AGGREGATE_UID_PREFIX, SYSTEM_OBJECT};

const fn code(text: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*text)
}

const TRANSPORT_BUILT_IN: u32 = code(b"bltn");
const TRANSPORT_BLUETOOTH: u32 = code(b"blue");
const TRANSPORT_BLUETOOTH_LE: u32 = code(b"blea");
const TRANSPORT_HDMI: u32 = code(b"hdmi");
const TRANSPORT_DISPLAY_PORT: u32 = code(b"dprt");
const TRANSPORT_AIRPLAY: u32 = code(b"airp");
const SOURCE_HEADPHONES: u32 = code(b"hdpn");

// Indices tirés des noms que donnent les fabricants : sans eux, le type d'un appareil Bluetooth ou USB reste inconnu.
const HEADPHONE_HINTS: [&str; 10] = ["airpods max", "headphone", "casque", "wh-", "qc", "quietcomfort", "studio", "solo", "momentum", "over-ear"];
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

fn guess(name: &str, transport: u32, data_source: Option<u32>) -> OutputKind {
    let lower = name.to_lowercase();
    let has = |hints: &[&str]| hints.iter().any(|hint| lower.contains(hint));
    if transport == TRANSPORT_BUILT_IN {
        return if data_source == Some(SOURCE_HEADPHONES) { OutputKind::Wired } else { OutputKind::Computer };
    }
    if matches!(transport, TRANSPORT_HDMI | TRANSPORT_DISPLAY_PORT) {
        return OutputKind::Display;
    }
    // « AirPods Max » doit passer avant « AirPods ».
    if has(&HEADPHONE_HINTS) {
        return OutputKind::Headphones;
    }
    if has(&EARBUD_HINTS) {
        return OutputKind::Earbuds;
    }
    if has(&SPEAKER_HINTS) || transport == TRANSPORT_AIRPLAY {
        return OutputKind::Speaker;
    }
    if matches!(transport, TRANSPORT_BLUETOOTH | TRANSPORT_BLUETOOTH_LE) {
        return OutputKind::Headphones;
    }
    OutputKind::Wired
}

fn describe(device: AudioObjectID, current: AudioObjectID) -> Option<OutputDevice> {
    let global = kAudioObjectPropertyScopeGlobal;
    let output = kAudioObjectPropertyScopeOutput;
    let streams = hal::read_list::<u32>(device, kAudioDevicePropertyStreams, output, "flux de sortie").ok()?;
    if streams.is_empty() {
        return None;
    }
    if hal::read::<u32>(device, kAudioDevicePropertyIsHidden, global, "sortie masquée").unwrap_or(0) != 0 {
        return None;
    }
    let uid = hal::read_string(device, kAudioDevicePropertyDeviceUID, "identifiant de sortie").ok()?.to_string();
    // L'agrégat privé du moteur d'effets n'est pas une sortie à proposer.
    if uid.starts_with(AGGREGATE_UID_PREFIX) {
        return None;
    }
    let name = hal::read_string(device, kAudioObjectPropertyName, "nom de sortie").ok()?.to_string();
    let transport = hal::read::<u32>(device, kAudioDevicePropertyTransportType, global, "type de sortie").unwrap_or(0);
    let data_source = hal::read::<u32>(device, kAudioDevicePropertyDataSource, output, "prise de sortie").ok();
    Some(OutputDevice { kind: guess(&name, transport, data_source), uid, name, current: device == current })
}

pub fn output_devices() -> Result<Vec<OutputDevice>, EngineError> {
    let devices = hal::read_list::<AudioObjectID>(SYSTEM_OBJECT, kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, "liste des sorties")?;
    let current = hal::default_output_device().unwrap_or(kAudioObjectUnknown);
    Ok(devices.into_iter().filter_map(|device| describe(device, current)).collect())
}

pub fn set_default_output(uid: &str) -> Result<(), EngineError> {
    let text: CFRetained<CFString> = CFString::from_str(uid);
    let reference = CFRetained::as_ptr(&text).as_ptr() as usize;
    let device = hal::read_qualified::<AudioObjectID, usize>(
        SYSTEM_OBJECT,
        kAudioHardwarePropertyTranslateUIDToDevice,
        kAudioObjectPropertyScopeGlobal,
        Some(&reference),
        "recherche de la sortie",
    )?;
    if device == kAudioObjectUnknown {
        return Err(EngineError::Unsupported("sortie audio introuvable".into()));
    }
    let address = hal::address(kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal);
    // SAFETY: l'adresse et la valeur sont des variables locales vivantes, et la taille annoncée est celle d'un AudioObjectID.
    let status = unsafe {
        AudioObjectSetPropertyData(
            SYSTEM_OBJECT,
            NonNull::from(&address),
            0,
            ptr::null(),
            size_of::<AudioObjectID>() as u32,
            NonNull::from(&device).cast::<c_void>(),
        )
    };
    hal::check("choix de la sortie par défaut", status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guesses_kind_from_name() {
        assert_eq!(guess("AirPods Pro de Morgan", TRANSPORT_BLUETOOTH, None), OutputKind::Earbuds);
        assert_eq!(guess("AirPods Max", TRANSPORT_BLUETOOTH, None), OutputKind::Headphones);
        assert_eq!(guess("Nothing Headphone (1)", TRANSPORT_BLUETOOTH, None), OutputKind::Headphones);
        assert_eq!(guess("Nothing Ear (2)", TRANSPORT_BLUETOOTH, None), OutputKind::Earbuds);
        assert_eq!(guess("Haut-parleurs MacBook Pro", TRANSPORT_BUILT_IN, None), OutputKind::Computer);
        assert_eq!(guess("Haut-parleurs MacBook Pro", TRANSPORT_BUILT_IN, Some(SOURCE_HEADPHONES)), OutputKind::Wired);
        assert_eq!(guess("USB Audio", code(b"usb "), None), OutputKind::Wired);
    }

    #[test]
    #[ignore = "lit les sorties réelles du Mac"]
    fn lists_outputs() {
        for device in output_devices().unwrap() {
            println!("{:?} {} {}", device.kind, device.name, device.current);
        }
    }
}
