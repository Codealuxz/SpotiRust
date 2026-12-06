//! Sorties audio de Windows : listées par MMDevice, choisies par `IPolicyConfig`.
//!
//! Windows ne documente aucune API pour changer la sortie par défaut. `IPolicyConfig` est l'interface
//! qu'utilisent le panneau Son et les outils connus (EarTrumpet, SoundSwitch) ; elle est stable depuis Windows 7.

#![allow(non_snake_case)]

use std::ffi::c_void;
use std::thread;

use wasapi::{Device, DeviceEnumerator, Direction};
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{eCommunications, eConsole, eMultimedia};
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance};
use windows::core::{GUID, HRESULT, HSTRING, IUnknown, IUnknown_Vtbl, PCWSTR, interface};

use super::{OutputDevice, OutputKind, personal_kind, sounds_like_speaker};
use crate::EngineError;

const POLICY_CONFIG_CLIENT: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
const DISPLAY_HINTS: [&str; 5] = ["hdmi", "displayport", "display audio", "nvidia high definition", "amd high definition"];
/// Description que Windows donne aux haut-parleurs de la machine elle-même.
const BUILT_IN_DESCRIPTIONS: [&str; 2] = ["speakers", "haut-parleurs"];

// Seul `SetDefaultEndpoint` sert : les méthodes d'avant gardent leur place dans la table virtuelle.
#[interface("f8679f50-850a-41cf-9c72-430f290290c8")]
unsafe trait IPolicyConfig: IUnknown {
    fn GetMixFormat(&self, device: PCWSTR, format: *mut *mut c_void) -> HRESULT;
    fn GetDeviceFormat(&self, device: PCWSTR, default: i32, format: *mut *mut c_void) -> HRESULT;
    fn ResetDeviceFormat(&self, device: PCWSTR) -> HRESULT;
    fn SetDeviceFormat(&self, device: PCWSTR, endpoint: *mut c_void, mix: *mut c_void) -> HRESULT;
    fn GetProcessingPeriod(&self, device: PCWSTR, default: i32, period: *mut i64, minimum: *mut i64) -> HRESULT;
    fn SetProcessingPeriod(&self, device: PCWSTR, period: *mut i64) -> HRESULT;
    fn GetShareMode(&self, device: PCWSTR, mode: *mut c_void) -> HRESULT;
    fn SetShareMode(&self, device: PCWSTR, mode: *mut c_void) -> HRESULT;
    fn GetPropertyValue(&self, device: PCWSTR, store: i32, key: *const c_void, value: *mut c_void) -> HRESULT;
    fn SetPropertyValue(&self, device: PCWSTR, store: i32, key: *const c_void, value: *mut c_void) -> HRESULT;
    fn SetDefaultEndpoint(&self, device: PCWSTR, role: i32) -> HRESULT;
    fn SetEndpointVisibility(&self, device: PCWSTR, visible: i32) -> HRESULT;
}

fn failed(call: &'static str) -> impl Fn(String) -> EngineError {
    move |detail| EngineError::Wasapi { call, detail }
}

/// Le fil de l'interface est déjà en COM « STA » : chaque appel passe par un fil à lui, en COM « MTA ».
fn on_com_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    thread::spawn(move || {
        let _ = wasapi::initialize_mta();
        let result = work();
        // SAFETY: équilibre l'initialisation ci-dessus ; les objets COM de `work` sont déjà libérés.
        unsafe { wasapi::deinitialize() };
        result
    })
    .join()
    .ok()
}

fn guess(name: &str, description: &str) -> OutputKind {
    let lower = format!("{name} {description}").to_lowercase();
    if let Some(kind) = personal_kind(&lower) {
        return kind;
    }
    if DISPLAY_HINTS.iter().any(|hint| lower.contains(hint)) {
        return OutputKind::Display;
    }
    // Le nom reprend la description (« Speakers (…) ») : seul le reste dit s'il s'agit d'une vraie enceinte.
    let generic = description.to_lowercase();
    if sounds_like_speaker(&name.to_lowercase().replace(&generic, "")) {
        return OutputKind::Speaker;
    }
    if BUILT_IN_DESCRIPTIONS.contains(&generic.as_str()) { OutputKind::Computer } else { OutputKind::Wired }
}

fn describe(device: &Device, current: &str) -> Option<OutputDevice> {
    let uid = device.get_id().ok()?;
    let name = device.get_friendlyname().ok()?;
    let description = device.get_description().unwrap_or_default();
    Some(OutputDevice { kind: guess(&name, &description), current: uid == current, uid, name })
}

fn list() -> Result<Vec<OutputDevice>, String> {
    let enumerator = DeviceEnumerator::new().map_err(|error| error.to_string())?;
    let current = enumerator.get_default_device(Direction::Render).and_then(|device| device.get_id()).unwrap_or_default();
    let collection = enumerator.get_device_collection(Direction::Render).map_err(|error| error.to_string())?;
    let count = collection.get_nbr_devices().map_err(|error| error.to_string())?;
    Ok((0..count).filter_map(|index| collection.get_device_at_index(index).ok()).filter_map(|device| describe(&device, &current)).collect())
}

pub fn output_devices() -> Result<Vec<OutputDevice>, EngineError> {
    on_com_thread(list).unwrap_or_else(|| Err("fil interrompu".into())).map_err(failed("liste des sorties"))
}

fn make_default(uid: &str) -> Result<(), String> {
    // SAFETY: CLSID et IID connus du système ; COM est initialisé sur ce fil.
    let policy: IPolicyConfig = unsafe { CoCreateInstance(&POLICY_CONFIG_CLIENT, None, CLSCTX_ALL) }.map_err(|error| error.to_string())?;
    let id = HSTRING::from(uid);
    // Les trois rôles, comme le panneau Son : sinon les appels et les notifications resteraient sur l'ancienne sortie.
    for role in [eConsole, eMultimedia, eCommunications] {
        // SAFETY: `id` vit jusqu'à la fin de la boucle et se termine par un zéro.
        unsafe { policy.SetDefaultEndpoint(PCWSTR(id.as_ptr()), role.0) }.ok().map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn set_default_output(uid: &str) -> Result<(), EngineError> {
    let uid = uid.to_owned();
    on_com_thread(move || make_default(&uid)).unwrap_or_else(|| Err("fil interrompu".into())).map_err(failed("choix de la sortie par défaut"))
}

fn read_volume() -> Option<f32> {
    let device = DeviceEnumerator::new().ok()?.get_default_device(Direction::Render).ok()?;
    // SAFETY: COM est initialisé sur ce fil et `IAudioEndpointVolume` est une interface d'activation documentée.
    let volume: IAudioEndpointVolume = unsafe { device.as_immdevice().Activate(CLSCTX_ALL, None) }.ok()?;
    // SAFETY: simples lectures sur une interface valide.
    if unsafe { volume.GetMute() }.ok()?.as_bool() {
        return Some(0.0);
    }
    unsafe { volume.GetMasterVolumeLevelScalar() }.ok()
}

pub fn output_volume() -> Option<f32> {
    on_com_thread(read_volume).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guesses_kind() {
        assert_eq!(guess("Speakers (Realtek(R) Audio)", "Speakers"), OutputKind::Computer);
        assert_eq!(guess("Casque (WH-1000XM5)", "Casque"), OutputKind::Headphones);
        assert_eq!(guess("LG ULTRAGEAR (NVIDIA High Definition Audio)", "LG ULTRAGEAR"), OutputKind::Display);
        assert_eq!(guess("JBL Flip 6", "Speakers"), OutputKind::Speaker);
    }
}
