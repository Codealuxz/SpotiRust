//! Sorties audio du Mac, lues et choisies par Core Audio.

use std::ffi::c_void;
use std::ptr::{self, NonNull};

use objc2_core_audio::{
    AudioObjectID, AudioObjectSetPropertyData, kAudioDevicePropertyDataSource, kAudioDevicePropertyDeviceUID,
    kAudioDevicePropertyIsHidden, kAudioDevicePropertyMute, kAudioDevicePropertyStreams, kAudioDevicePropertyVolumeScalar, kAudioDevicePropertyTransportType,
    kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDevices, kAudioHardwarePropertyTranslateUIDToDevice,
    kAudioObjectPropertyName, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyScopeOutput, kAudioObjectUnknown,
};
use objc2_core_foundation::{CFRetained, CFString};

use super::{OutputDevice, OutputKind, personal_kind, sounds_like_speaker};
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

fn guess(name: &str, transport: u32, data_source: Option<u32>) -> OutputKind {
    let lower = name.to_lowercase();
    if transport == TRANSPORT_BUILT_IN {
        return if data_source == Some(SOURCE_HEADPHONES) { OutputKind::Wired } else { OutputKind::Computer };
    }
    if matches!(transport, TRANSPORT_HDMI | TRANSPORT_DISPLAY_PORT) {
        return OutputKind::Display;
    }
    if let Some(kind) = personal_kind(&lower) {
        return kind;
    }
    if sounds_like_speaker(&lower) || transport == TRANSPORT_AIRPLAY {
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

/// Volume du canal le plus fort quand la sortie n'a pas de volume principal (cas courant des enceintes USB).
fn channel_volume(device: AudioObjectID) -> Option<f32> {
    [1, 2]
        .into_iter()
        .filter_map(|channel| hal::read_element::<f32>(device, kAudioDevicePropertyVolumeScalar, kAudioObjectPropertyScopeOutput, channel, "volume du canal").ok())
        .reduce(f32::max)
}

pub fn output_volume() -> Option<f32> {
    let device = hal::default_output_device().ok()?;
    let output = kAudioObjectPropertyScopeOutput;
    if hal::read::<u32>(device, kAudioDevicePropertyMute, output, "sourdine de la sortie").unwrap_or(0) != 0 {
        return Some(0.0);
    }
    hal::read::<f32>(device, kAudioDevicePropertyVolumeScalar, output, "volume de la sortie").ok().or_else(|| channel_volume(device))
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
        println!("volume {:?}", output_volume());
    }
}
