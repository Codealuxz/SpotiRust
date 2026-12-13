//! Enveloppes sûres autour de l'API publique Core Audio : propriétés d'objets, tap de processus,
//! agrégat privé, rappel d'entrée/sortie. Chaque ressource est rendue au système par son `Drop`.

use std::ffi::{CStr, c_void};
use std::mem::{self, MaybeUninit};
use std::ptr::{self, NonNull};

use objc2::AnyThread;
use objc2_core_audio::{
    AudioDeviceCreateIOProcID, AudioDeviceDestroyIOProcID, AudioDeviceIOProc, AudioDeviceIOProcID, AudioDeviceStart,
    AudioDeviceStop, AudioHardwareCreateAggregateDevice, AudioHardwareDestroyAggregateDevice, AudioObjectAddPropertyListener,
    AudioObjectGetPropertyData, AudioObjectGetPropertyDataSize, AudioObjectID, AudioObjectPropertyAddress,
    AudioObjectPropertyScope, AudioObjectPropertySelector, AudioObjectRemovePropertyListener, AudioObjectSetPropertyData,
    CATapDescription, CATapMuteBehavior, kAudioAggregateDeviceIsPrivateKey, kAudioAggregateDeviceIsStackedKey,
    kAudioAggregateDeviceMainSubDeviceKey, kAudioAggregateDeviceNameKey, kAudioAggregateDeviceSubDeviceListKey,
    kAudioAggregateDeviceTapListKey, kAudioAggregateDeviceUIDKey, kAudioDevicePropertyDeviceUID,
    kAudioDevicePropertyBufferFrameSize, kAudioDevicePropertyIOProcStreamUsage, kAudioDevicePropertyNominalSampleRate, kAudioDevicePropertyStreams,
    kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyProcessObjectList,
    kAudioHardwarePropertyTranslatePIDToProcessObject, kAudioObjectPropertyElementMain, kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyScopeInput, kAudioObjectSystemObject, kAudioObjectUnknown, kAudioProcessPropertyBundleID,
    kAudioProcessPropertyIsRunningInput, kAudioProcessPropertyIsRunningOutput, kAudioProcessPropertyPID, kAudioSubDeviceUIDKey, kAudioSubTapDriftCompensationKey,
    kAudioSubTapUIDKey, kAudioTapPropertyFormat, kAudioTapPropertyUID,
};
use objc2_core_audio_types::AudioStreamBasicDescription;
use objc2_core_foundation::{CFArray, CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_foundation::{NSArray, NSNumber, NSString};

use crate::EngineError;

pub(crate) const SYSTEM_OBJECT: AudioObjectID = kAudioObjectSystemObject as AudioObjectID;
const TAP_NAME: &str = "SpotiRust FX";
pub(crate) const AGGREGATE_UID_PREFIX: &str = "fr.codealuxz.audiofx.";
const TAP_STREAM_COUNT: usize = 1;

pub(crate) type Status = i32;
type CreateProcessTap = unsafe extern "C-unwind" fn(Option<&CATapDescription>, *mut AudioObjectID) -> Status;
type DestroyProcessTap = unsafe extern "C-unwind" fn(AudioObjectID) -> Status;
type Callback = Box<dyn Fn() + Send + Sync>;

/// Types dont n'importe quelle suite d'octets est une valeur valide : Core Audio les remplit tels quels.
///
/// # Safety
/// Le type ne doit contenir ni référence, ni valeur de niche, ni invariant.
pub(crate) unsafe trait PlainData: Copy {}
unsafe impl PlainData for u32 {}
unsafe impl PlainData for i32 {}
unsafe impl PlainData for f32 {}
unsafe impl PlainData for f64 {}
unsafe impl PlainData for usize {}
unsafe impl PlainData for AudioStreamBasicDescription {}

pub(crate) fn check(call: &'static str, status: Status) -> Result<(), EngineError> {
    if status == 0 { Ok(()) } else { Err(EngineError::CoreAudio { call, status }) }
}

pub(crate) fn address(selector: AudioObjectPropertySelector, scope: AudioObjectPropertyScope) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress { mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain }
}

pub(crate) fn read<T: PlainData>(
    object: AudioObjectID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope,
    call: &'static str,
) -> Result<T, EngineError> {
    read_qualified::<T, u32>(object, selector, scope, None, call)
}

pub(crate) fn read_qualified<T: PlainData, Q: PlainData>(
    object: AudioObjectID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope,
    qualifier: Option<&Q>,
    call: &'static str,
) -> Result<T, EngineError> {
    read_at(address(selector, scope), qualifier, object, call)
}

/// Propriété d'un canal précis (1 = gauche, 2 = droite) : certaines sorties n'ont pas de volume principal.
pub(crate) fn read_element<T: PlainData>(
    object: AudioObjectID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope,
    element: u32,
    call: &'static str,
) -> Result<T, EngineError> {
    let address = AudioObjectPropertyAddress { mSelector: selector, mScope: scope, mElement: element };
    read_at(address, None::<&u32>, object, call)
}

fn read_at<T: PlainData, Q: PlainData>(address: AudioObjectPropertyAddress, qualifier: Option<&Q>, object: AudioObjectID, call: &'static str) -> Result<T, EngineError> {
    let mut value = MaybeUninit::<T>::zeroed();
    let mut size = size_of::<T>() as u32;
    let (qualifier_size, qualifier) = match qualifier {
        Some(qualifier) => (size_of::<Q>() as u32, ptr::from_ref(qualifier).cast::<c_void>()),
        None => (0, ptr::null()),
    };
    // SAFETY: les pointeurs visent des variables locales vivantes, et `size` annonce exactement la place disponible.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object,
            NonNull::from(&address),
            qualifier_size,
            qualifier,
            NonNull::from(&mut size),
            NonNull::from(&mut value).cast(),
        )
    };
    check(call, status)?;
    // SAFETY: la mémoire est initialisée à zéro et `PlainData` garantit que tout contenu est valide.
    Ok(unsafe { value.assume_init() })
}

pub(crate) fn read_list<T: PlainData>(
    object: AudioObjectID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope,
    call: &'static str,
) -> Result<Vec<T>, EngineError> {
    let address = address(selector, scope);
    let mut size = 0u32;
    // SAFETY: pointeurs sur des variables locales vivantes.
    let status = unsafe { AudioObjectGetPropertyDataSize(object, NonNull::from(&address), 0, ptr::null(), NonNull::from(&mut size)) };
    check(call, status)?;

    let mut items = Vec::<T>::with_capacity(size as usize / size_of::<T>());
    let Some(buffer) = NonNull::new(items.as_mut_ptr()).filter(|_| items.capacity() > 0) else {
        return Ok(items);
    };
    size = (items.capacity() * size_of::<T>()) as u32;
    // SAFETY: `buffer` offre `size` octets ; Core Audio écrit au plus cette taille et la met à jour.
    let status =
        unsafe { AudioObjectGetPropertyData(object, NonNull::from(&address), 0, ptr::null(), NonNull::from(&mut size), buffer.cast()) };
    check(call, status)?;
    // SAFETY: les `size` premiers octets viennent d'être écrits et `size` ne dépasse pas la capacité.
    unsafe { items.set_len((size as usize / size_of::<T>()).min(items.capacity())) };
    Ok(items)
}

pub(crate) fn read_string(object: AudioObjectID, selector: AudioObjectPropertySelector, call: &'static str) -> Result<CFRetained<CFString>, EngineError> {
    let pointer = read::<usize>(object, selector, kAudioObjectPropertyScopeGlobal, call)? as *mut CFString;
    let string = NonNull::new(pointer).ok_or_else(|| EngineError::Unsupported(format!("{call} : chaîne absente")))?;
    // SAFETY: ces propriétés renvoient une CFString dont l'appelant devient propriétaire (cf. AudioHardware.h).
    Ok(unsafe { CFRetained::from_raw(string) })
}

fn text(value: &str) -> CFRetained<CFString> {
    CFString::from_str(value)
}

fn key(name: &CStr) -> CFRetained<CFString> {
    text(&name.to_string_lossy())
}

pub(crate) struct ProcessObject {
    pub(crate) pid: i32,
    pub(crate) bundle_id: String,
    pub(crate) is_playing: bool,
    pub(crate) is_recording: bool,
}

pub(crate) fn audio_processes() -> Result<Vec<ProcessObject>, EngineError> {
    let global = kAudioObjectPropertyScopeGlobal;
    let objects = read_list::<AudioObjectID>(SYSTEM_OBJECT, kAudioHardwarePropertyProcessObjectList, global, "liste des processus audio")?;
    // Un processus peut disparaître entre la liste et la lecture de ses propriétés : il est alors ignoré.
    let describe = |object| {
        let pid = read::<i32>(object, kAudioProcessPropertyPID, global, "PID du processus audio").ok()?;
        let bundle_id = read_string(object, kAudioProcessPropertyBundleID, "identifiant du processus audio")
            .map(|bundle_id| bundle_id.to_string())
            .unwrap_or_default();
        let is_playing = read::<u32>(object, kAudioProcessPropertyIsRunningOutput, global, "activité du processus audio").ok()? != 0;
        let is_recording = read::<u32>(object, kAudioProcessPropertyIsRunningInput, global, "micro du processus audio").is_ok_and(|value| value != 0);
        Some(ProcessObject { pid, bundle_id, is_playing, is_recording })
    };
    Ok(objects.into_iter().filter_map(describe).collect())
}

pub(crate) fn process_object(pid: i32) -> Result<Option<AudioObjectID>, EngineError> {
    let object = read_qualified::<AudioObjectID, i32>(
        SYSTEM_OBJECT,
        kAudioHardwarePropertyTranslatePIDToProcessObject,
        kAudioObjectPropertyScopeGlobal,
        Some(&pid),
        "recherche du processus audio",
    )?;
    Ok((object != kAudioObjectUnknown).then_some(object))
}

pub(crate) fn default_output_device() -> Result<AudioObjectID, EngineError> {
    let device = read::<AudioObjectID>(
        SYSTEM_OBJECT,
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        "sortie audio par défaut",
    )?;
    if device == kAudioObjectUnknown {
        return Err(EngineError::Unsupported("aucune sortie audio par défaut".into()));
    }
    Ok(device)
}

pub(crate) fn device_uid(device: AudioObjectID) -> Result<CFRetained<CFString>, EngineError> {
    read_string(device, kAudioDevicePropertyDeviceUID, "identifiant de la sortie audio")
}

/// Les fonctions de tap n'existent que depuis macOS 14.2 : les chercher à l'exécution évite qu'un
/// binaire qui embarque cette bibliothèque refuse de se lancer sur un système plus ancien.
fn tap_function(name: &CStr) -> Result<NonNull<c_void>, EngineError> {
    // SAFETY: `name` est une chaîne C valide ; `dlsym` ne fait que consulter les bibliothèques chargées.
    let symbol = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
    NonNull::new(symbol).ok_or_else(|| EngineError::Unsupported("les taps de processus exigent macOS 14.2 ou plus récent".into()))
}

pub(crate) struct Tap {
    id: AudioObjectID,
}

impl Tap {
    pub(crate) fn create(processes: &[AudioObjectID]) -> Result<Self, EngineError> {
        let create = tap_function(c"AudioHardwareCreateProcessTap")?;
        let numbers: Vec<_> = processes.iter().map(|&object| NSNumber::new_u32(object)).collect();
        // SAFETY: le tableau ne contient que des NSNumber d'identifiants d'objets processus, comme l'exige l'en-tête.
        let description =
            unsafe { CATapDescription::initStereoMixdownOfProcesses(CATapDescription::alloc(), &NSArray::from_retained_slice(&numbers)) };
        // SAFETY: simples accesseurs de propriétés sur un objet que nous venons de créer.
        unsafe {
            description.setName(&NSString::from_str(TAP_NAME));
            description.setPrivate(true);
            description.setMuteBehavior(CATapMuteBehavior::MutedWhenTapped);
        }
        let mut id = kAudioObjectUnknown;
        // SAFETY: le symbole trouvé a la signature déclarée dans AudioHardwareTapping.h ; `id` est une variable locale.
        let status = unsafe { mem::transmute::<NonNull<c_void>, CreateProcessTap>(create)(Some(&description), &mut id) };
        check("AudioHardwareCreateProcessTap", status)?;
        Ok(Self { id })
    }

    pub(crate) fn uid(&self) -> Result<CFRetained<CFString>, EngineError> {
        read_string(self.id, kAudioTapPropertyUID, "identifiant du tap")
    }

    pub(crate) fn format(&self) -> Result<AudioStreamBasicDescription, EngineError> {
        read(self.id, kAudioTapPropertyFormat, kAudioObjectPropertyScopeGlobal, "format du tap")
    }
}

impl Drop for Tap {
    fn drop(&mut self) {
        if let Ok(destroy) = tap_function(c"AudioHardwareDestroyProcessTap") {
            // SAFETY: même signature que dans AudioHardwareTapping.h ; l'identifiant vient de la création.
            // Un échec ne laisse rien à faire : le système détruit un tap privé avec son processus.
            unsafe { mem::transmute::<NonNull<c_void>, DestroyProcessTap>(destroy)(self.id) };
        }
    }
}

pub(crate) struct AggregateDevice {
    id: AudioObjectID,
}

impl AggregateDevice {
    /// Agrégat privé : la sortie réelle donne l'horloge, le tap fournit l'entrée (dérive compensée).
    pub(crate) fn create(output_uid: &CFString, tap_uid: &CFString) -> Result<Self, EngineError> {
        let enabled = CFNumber::new_i32(1);
        let disabled = CFNumber::new_i32(0);
        let uid = text(&format!("{AGGREGATE_UID_PREFIX}{tap_uid}"));
        let name = text(TAP_NAME);
        let sub_device = CFDictionary::<CFString, CFType>::from_slices(&[&*key(kAudioSubDeviceUIDKey)], &[output_uid]);
        let sub_tap = CFDictionary::<CFString, CFType>::from_slices(
            &[&*key(kAudioSubTapUIDKey), &*key(kAudioSubTapDriftCompensationKey)],
            &[tap_uid, &enabled],
        );
        let sub_devices = CFArray::from_objects(&[&*sub_device]);
        let sub_taps = CFArray::from_objects(&[&*sub_tap]);
        let description = CFDictionary::<CFString, CFType>::from_slices(
            &[
                &*key(kAudioAggregateDeviceUIDKey),
                &*key(kAudioAggregateDeviceNameKey),
                &*key(kAudioAggregateDeviceIsPrivateKey),
                &*key(kAudioAggregateDeviceIsStackedKey),
                &*key(kAudioAggregateDeviceMainSubDeviceKey),
                &*key(kAudioAggregateDeviceSubDeviceListKey),
                &*key(kAudioAggregateDeviceTapListKey),
            ],
            &[&uid, &name, &enabled, &disabled, output_uid, &sub_devices, &sub_taps],
        );

        let mut id = kAudioObjectUnknown;
        // SAFETY: le dictionnaire suit les clés et types décrits dans AudioHardware.h ; `id` est une variable locale.
        let status = unsafe { AudioHardwareCreateAggregateDevice(description.as_ref(), NonNull::from(&mut id)) };
        check("AudioHardwareCreateAggregateDevice", status)?;
        Ok(Self { id })
    }

    pub(crate) const fn id(&self) -> AudioObjectID {
        self.id
    }

    pub(crate) fn sample_rate(&self) -> Result<f64, EngineError> {
        read(self.id, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, "fréquence de l'agrégat")
    }
}

impl Drop for AggregateDevice {
    fn drop(&mut self) {
        // SAFETY: l'identifiant vient de la création. Un échec ne laisse rien à faire : privé, l'agrégat disparaît avec le processus.
        unsafe { AudioHardwareDestroyAggregateDevice(self.id) };
    }
}

pub(crate) struct IoProc {
    device: AudioObjectID,
    id: AudioDeviceIOProcID,
    running: bool,
}

impl IoProc {
    /// # Safety
    /// `client` doit rester valide, et n'être utilisé que par `callback`, jusqu'à la destruction de l'`IoProc`.
    pub(crate) unsafe fn create(device: &AggregateDevice, callback: AudioDeviceIOProc, client: *mut c_void) -> Result<Self, EngineError> {
        let mut id: AudioDeviceIOProcID = None;
        // SAFETY: `id` est une variable locale ; la validité de `client` est garantie par l'appelant.
        let status = unsafe { AudioDeviceCreateIOProcID(device.id, callback, client, NonNull::from(&mut id)) };
        check("AudioDeviceCreateIOProcID", status)?;
        Ok(Self { device: device.id, id, running: false })
    }

    /// Si la sortie réelle a aussi des entrées (casque avec micro), l'agrégat les expose avant celle du tap :
    /// on les désactive pour ce rappel, afin de ne jamais ouvrir un micro pour rien.
    pub(crate) fn listen_to_tap_only(&self) -> Result<(), EngineError> {
        let input = kAudioObjectPropertyScopeInput;
        let streams = read_list::<AudioObjectID>(self.device, kAudioDevicePropertyStreams, input, "flux d'entrée de l'agrégat")?;
        let (Some(callback), true) = (self.id, streams.len() > TAP_STREAM_COUNT) else {
            return Ok(());
        };
        // Disposition de AudioHardwareIOProcStreamUsage : pointeur du rappel, nombre de flux, puis un UInt32 par flux.
        let mut usage = vec![0u64; 2 + streams.len().div_ceil(2)];
        let flags_offset = size_of::<usize>() + size_of::<u32>();
        let size = flags_offset + streams.len() * size_of::<u32>();
        // SAFETY: `usage` couvre `size` octets, aligné sur 8, et les écritures restent dans cette zone.
        let status = unsafe {
            let bytes = usage.as_mut_ptr().cast::<u8>();
            bytes.cast::<usize>().write(callback as usize);
            bytes.add(size_of::<usize>()).cast::<u32>().write(streams.len() as u32);
            let flags = bytes.add(flags_offset).cast::<u32>();
            for index in 0..streams.len() {
                flags.add(index).write(u32::from(index + TAP_STREAM_COUNT >= streams.len()));
            }
            let address = address(kAudioDevicePropertyIOProcStreamUsage, input);
            let data = NonNull::new_unchecked(bytes).cast();
            AudioObjectSetPropertyData(self.device, NonNull::from(&address), 0, ptr::null(), size as u32, data)
        };
        check("désactivation des entrées matérielles", status)
    }

    pub(crate) fn start(&mut self) -> Result<(), EngineError> {
        // SAFETY: `id` vient de AudioDeviceCreateIOProcID sur ce même périphérique.
        check("AudioDeviceStart", unsafe { AudioDeviceStart(self.device, self.id) })?;
        self.running = true;
        Ok(())
    }
}

impl Drop for IoProc {
    fn drop(&mut self) {
        // SAFETY: `id` vient de AudioDeviceCreateIOProcID sur ce même périphérique. Après ces deux appels
        // le rappel n'est plus invoqué ; un échec signifie que le périphérique a déjà disparu.
        unsafe {
            if self.running {
                AudioDeviceStop(self.device, self.id);
            }
            AudioDeviceDestroyIOProcID(self.device, self.id);
        }
    }
}

/// Prévient quand une propriété d'un objet Core Audio change : sortie par défaut, périphérique débranché,
/// fréquence changée par une autre app, surcharge du rappel.
pub(crate) struct PropertyListener {
    object: AudioObjectID,
    address: AudioObjectPropertyAddress,
    callback: NonNull<Callback>,
}

// SAFETY: le pointeur vise une fermeture `Send + Sync` dont cette valeur est seule propriétaire,
// et aucune méthode ne la modifie.
unsafe impl Send for PropertyListener {}
unsafe impl Sync for PropertyListener {}

impl PropertyListener {
    pub(crate) fn install(
        object: AudioObjectID,
        selector: AudioObjectPropertySelector,
        call: &'static str,
        callback: impl Fn() + Send + Sync + 'static,
    ) -> Result<Self, EngineError> {
        let callback = NonNull::from(Box::leak(Box::new(Box::new(callback) as Callback)));
        let listener = Self { object, address: address(selector, kAudioObjectPropertyScopeGlobal), callback };
        // SAFETY: la fermeture vit jusqu'au `Drop`, qui retire d'abord cette écoute.
        let status = unsafe { AudioObjectAddPropertyListener(object, NonNull::from(&listener.address), Some(property_changed), callback.as_ptr().cast()) };
        check(call, status).map(|()| listener)
    }

    pub(crate) fn default_output(callback: impl Fn() + Send + Sync + 'static) -> Result<Self, EngineError> {
        Self::install(SYSTEM_OBJECT, kAudioHardwarePropertyDefaultOutputDevice, "écoute de la sortie par défaut", callback)
    }
}

impl Drop for PropertyListener {
    fn drop(&mut self) {
        // SAFETY: mêmes arguments qu'à l'installation ; la fermeture n'est libérée qu'une fois l'écoute retirée.
        unsafe {
            let client = self.callback.as_ptr().cast();
            AudioObjectRemovePropertyListener(self.object, NonNull::from(&self.address), Some(property_changed), client);
            drop(Box::from_raw(self.callback.as_ptr()));
        }
    }
}

unsafe extern "C-unwind" fn property_changed(_: AudioObjectID, _: u32, _: NonNull<AudioObjectPropertyAddress>, client: *mut c_void) -> Status {
    // SAFETY: `client` est la fermeture confiée à `install`, vivante tant que l'écoute existe.
    let callback = unsafe { &*client.cast::<Callback>() };
    callback();
    0
}

/// Taille des blocs que Core Audio demande au rappel. Plus grande, elle laisse plus de marge au traitement.
pub(crate) fn buffer_frames(device: AudioObjectID) -> Result<u32, EngineError> {
    read(device, kAudioDevicePropertyBufferFrameSize, kAudioObjectPropertyScopeGlobal, "taille des blocs")
}

pub(crate) fn set_buffer_frames(device: AudioObjectID, frames: u32) -> Result<(), EngineError> {
    let address = address(kAudioDevicePropertyBufferFrameSize, kAudioObjectPropertyScopeGlobal);
    // SAFETY: la propriété attend un UInt32, `frames` en est un, vivant pendant l'appel.
    let status = unsafe { AudioObjectSetPropertyData(device, NonNull::from(&address), 0, ptr::null(), size_of::<u32>() as u32, NonNull::from(&frames).cast()) };
    check("taille des blocs", status)
}
