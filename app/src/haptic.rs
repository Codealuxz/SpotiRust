//! Retour haptique du trackpad Force Touch. Il n'existe que sur macOS : ailleurs la demande est ignorée.

use serde::Deserialize;

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Haptic {
    Light,
    Medium,
    Strong,
}

/// Une vibration du moteur : hauteur, part de la force, durée et départ en millisecondes.
#[derive(Clone, Copy, Debug)]
pub struct Tone {
    pub hz: f32,
    pub amp: f32,
    pub ms: f32,
    pub delay: f32,
}

/// Vibration sur mesure, à la force `level` (0 à 1). `false` si le moteur n'est pas là ou ne sait pas les jouer.
#[cfg(target_os = "macos")]
pub fn play_tones(tones: &[Tone], level: f32) -> bool {
    tones.is_empty() || actuator::play_tones(tones, level)
}

#[cfg(not(target_os = "macos"))]
pub fn play_tones(_tones: &[Tone], _level: f32) -> bool {
    false
}

/// Vibration préparée d'avance : la lancer ne prend alors presque pas de temps, ce qui permet d'enchaîner à l'instant juste.
#[cfg(target_os = "macos")]
pub struct Prepared(actuator::Prepared);

#[cfg(target_os = "macos")]
impl Prepared {
    pub fn new(tones: &[Tone]) -> Option<Self> {
        actuator::Prepared::new(tones).map(Self)
    }

    pub fn play(&self, level: f32) -> bool {
        self.0.play(level)
    }
}

#[cfg(not(target_os = "macos"))]
pub struct Prepared;

#[cfg(not(target_os = "macos"))]
impl Prepared {
    pub fn new(_tones: &[Tone]) -> Option<Self> {
        None
    }

    pub fn play(&self, _level: f32) -> bool {
        false
    }
}

/// Retour d'interface : la secousse standard de macOS, donnée seulement si un doigt touche le trackpad.
#[cfg(target_os = "macos")]
pub fn play(kind: Haptic) {
    use objc2_app_kit::{NSHapticFeedbackManager, NSHapticFeedbackPattern, NSHapticFeedbackPerformanceTime, NSHapticFeedbackPerformer};

    let pattern = match kind {
        Haptic::Light => NSHapticFeedbackPattern::Alignment,
        Haptic::Medium => NSHapticFeedbackPattern::Generic,
        Haptic::Strong => NSHapticFeedbackPattern::LevelChange,
    };
    NSHapticFeedbackManager::defaultPerformer().performFeedbackPattern_performanceTime(pattern, NSHapticFeedbackPerformanceTime::Now);
}

#[cfg(not(target_os = "macos"))]
pub fn play(_kind: Haptic) {}

/// Son haptique : le moteur du trackpad est commandé directement, doigt posé ou non, avec trois vraies forces.
/// Si le système ne l'expose pas, on retombe sur la secousse standard.
#[cfg(target_os = "macos")]
pub fn pulse(kind: Haptic) {
    if !actuator::actuate(kind) {
        play(kind);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn pulse(_kind: Haptic) {}

/// Un trackpad Force Touch est-il là ? Sur un Mac de bureau à la souris, ou hors macOS, non.
#[cfg(target_os = "macos")]
pub fn available() -> bool {
    actuator::available()
}

#[cfg(not(target_os = "macos"))]
pub fn available() -> bool {
    false
}

/// La même secousse depuis n'importe quel fil ; `false` si le moteur n'est pas accessible.
#[cfg(target_os = "macos")]
pub fn pulse_direct(kind: Haptic) -> bool {
    actuator::actuate(kind)
}

#[cfg(not(target_os = "macos"))]
pub fn pulse_direct(_kind: Haptic) -> bool {
    false
}

/// Le moteur du trackpad n'a pas d'interface publique : il se pilote par la bibliothèque système du multitouch,
/// chargée à l'exécution pour que l'app démarre même si une version de macOS la retire.
#[cfg(target_os = "macos")]
mod actuator {
    use std::ffi::{CStr, c_char, c_void};
    use std::sync::{Mutex, OnceLock, PoisonError};
    use std::time::{Duration, Instant};

    use super::{Haptic, Tone};

    type CfRef = *const c_void;
    type IoObject = u32;
    type Create = unsafe extern "C" fn(u64) -> CfRef;
    type Open = unsafe extern "C" fn(CfRef) -> i32;
    type Close = unsafe extern "C" fn(CfRef) -> i32;
    type CreateActuation = unsafe extern "C" fn(CfRef, i32) -> CfRef;
    type PlayActuation = unsafe extern "C" fn(CfRef, CfRef, u32, f32, f32) -> i32;
    type Actuate = unsafe extern "C" fn(CfRef, i32, u32, f32, f32) -> i32;

    const LIBRARY: &CStr = c"/System/Library/PrivateFrameworks/MultitouchSupport.framework/MultitouchSupport";
    const DEVICE_CLASS: &CStr = c"AppleMultitouchDevice";
    const KEY_SUPPORTED: &CStr = c"ActuationSupported";
    const KEY_DEVICE_ID: &CStr = c"Multitouch ID";
    const UTF8: u32 = 0x0800_0100;
    const NUMBER_SINT64: isize = 4;
    const NUMBER_DOUBLE: isize = 13;
    // Numéros des secousses du moteur : clic faible, moyen, fort.
    const WEAK: i32 = 1;
    const MEDIUM: i32 = 4;
    const STRONG: i32 = 6;
    /// Un Magic Trackpad branché ou rallumé après le lancement est retrouvé, sans relire le registre à chaque secousse.
    const RESCAN_GAP: Duration = Duration::from_secs(5);

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IOServiceMatching(name: *const c_char) -> *mut c_void;
        fn IOServiceGetMatchingServices(main_port: u32, matching: *mut c_void, existing: *mut IoObject) -> i32;
        fn IOIteratorNext(iterator: IoObject) -> IoObject;
        fn IOObjectRelease(object: IoObject) -> i32;
        fn IORegistryEntryCreateCFProperty(entry: IoObject, key: CfRef, allocator: CfRef, options: u32) -> CfRef;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithCString(allocator: CfRef, text: *const c_char, encoding: u32) -> CfRef;
        fn CFGetTypeID(value: CfRef) -> usize;
        fn CFNumberGetTypeID() -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFNumberGetValue(number: CfRef, kind: isize, value: *mut c_void) -> u8;
        fn CFBooleanGetValue(boolean: CfRef) -> u8;
        fn CFRelease(value: CfRef);
        fn CFNumberCreate(allocator: CfRef, kind: isize, value: *const c_void) -> CfRef;
        fn CFArrayCreate(allocator: CfRef, values: *const CfRef, count: isize, callbacks: *const c_void) -> CfRef;
        fn CFDictionaryCreate(allocator: CfRef, keys: *const CfRef, values: *const CfRef, count: isize, key_callbacks: *const c_void, value_callbacks: *const c_void) -> CfRef;
        static kCFTypeArrayCallBacks: c_void;
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
    }

    struct Library {
        create: Create,
        open: Open,
        close: Option<Close>,
        actuate: Actuate,
        /// Vibrations sur mesure, absentes des vieux systèmes.
        custom: Option<(CreateActuation, PlayActuation)>,
    }

    // Les poignées sont gardées comme des entiers pour pouvoir servir depuis le fil du moteur audio.
    struct Actuators {
        handles: Vec<usize>,
        scanned: Option<Instant>,
    }

    static LIBRARY_FNS: OnceLock<Option<Library>> = OnceLock::new();
    static ACTUATORS: Mutex<Actuators> = Mutex::new(Actuators { handles: Vec::new(), scanned: None });

    unsafe fn property(entry: IoObject, name: &CStr) -> Option<CfRef> {
        unsafe {
            let key = CFStringCreateWithCString(std::ptr::null(), name.as_ptr(), UTF8);
            if key.is_null() {
                return None;
            }
            let value = IORegistryEntryCreateCFProperty(entry, key, std::ptr::null(), 0);
            CFRelease(key);
            (!value.is_null()).then_some(value)
        }
    }

    /// Les identifiants de tous les trackpads qui savent vibrer : l'interne et un Magic Trackpad peuvent être là ensemble,
    /// et la main n'est pas forcément sur le premier.
    fn device_ids() -> Vec<u64> {
        let mut found = Vec::new();
        unsafe {
            let matching = IOServiceMatching(DEVICE_CLASS.as_ptr());
            if matching.is_null() {
                return found;
            }
            let mut iterator: IoObject = 0;
            if IOServiceGetMatchingServices(0, matching, &mut iterator) != 0 {
                return found;
            }
            loop {
                let entry = IOIteratorNext(iterator);
                if entry == 0 {
                    break;
                }
                let supported = property(entry, KEY_SUPPORTED).is_some_and(|value| {
                    let yes = CFGetTypeID(value) == CFBooleanGetTypeID() && CFBooleanGetValue(value) != 0;
                    CFRelease(value);
                    yes
                });
                if supported && let Some(value) = property(entry, KEY_DEVICE_ID) {
                    let mut id: i64 = 0;
                    if CFGetTypeID(value) == CFNumberGetTypeID() && CFNumberGetValue(value, NUMBER_SINT64, (&raw mut id).cast()) != 0 {
                        found.push(id as u64);
                    }
                    CFRelease(value);
                }
                IOObjectRelease(entry);
            }
            IOObjectRelease(iterator);
        }
        found
    }

    fn library() -> Option<&'static Library> {
        LIBRARY_FNS
            .get_or_init(|| unsafe {
                let library = libc::dlopen(LIBRARY.as_ptr(), libc::RTLD_LAZY);
                if library.is_null() {
                    return None;
                }
                let symbol = |name: &CStr| {
                    let address = libc::dlsym(library, name.as_ptr());
                    (!address.is_null()).then_some(address)
                };
                Some(Library {
                    create: std::mem::transmute::<*mut c_void, Create>(symbol(c"MTActuatorCreateFromDeviceID")?),
                    open: std::mem::transmute::<*mut c_void, Open>(symbol(c"MTActuatorOpen")?),
                    close: symbol(c"MTActuatorClose").map(|address| std::mem::transmute::<*mut c_void, Close>(address)),
                    actuate: std::mem::transmute::<*mut c_void, Actuate>(symbol(c"MTActuatorActuate")?),
                    custom: symbol(c"MTActuationCreateFromDictionary").zip(symbol(c"MTActuationActuate")).map(|(create, play)| {
                        (std::mem::transmute::<*mut c_void, CreateActuation>(create), std::mem::transmute::<*mut c_void, PlayActuation>(play))
                    }),
                })
            })
            .as_ref()
    }

    fn rescan(state: &mut Actuators, library: &Library) {
        for handle in state.handles.drain(..) {
            unsafe {
                if let Some(close) = library.close {
                    close(handle as CfRef);
                }
                CFRelease(handle as CfRef);
            }
        }
        state.scanned = Some(Instant::now());
        for device in device_ids() {
            unsafe {
                let handle = (library.create)(device);
                if handle.is_null() {
                    continue;
                }
                if (library.open)(handle) == 0 {
                    state.handles.push(handle as usize);
                } else {
                    CFRelease(handle);
                }
            }
        }
    }

    fn fire(state: &Actuators, library: &Library, id: i32) -> bool {
        let mut any = false;
        for &handle in &state.handles {
            any |= unsafe { (library.actuate)(handle as CfRef, id, 0, 0.0, 0.0) } == 0;
        }
        any
    }

    /// Objet CoreFoundation que nous possédons, rendu à la fin.
    struct Owned(CfRef);

    impl Drop for Owned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn text(value: &CStr) -> Owned {
        Owned(unsafe { CFStringCreateWithCString(std::ptr::null(), value.as_ptr(), UTF8) })
    }

    fn number(value: f64) -> Owned {
        Owned(unsafe { CFNumberCreate(std::ptr::null(), NUMBER_DOUBLE, (&raw const value).cast()) })
    }

    /// Le dictionnaire garde ses propres références : `pairs` peut être rendu ensuite. Nul si une valeur manque.
    fn dictionary(pairs: &[(&CStr, Owned)]) -> Owned {
        let keys: Vec<Owned> = pairs.iter().map(|(key, _)| text(key)).collect();
        let raw_keys: Vec<CfRef> = keys.iter().map(|key| key.0).collect();
        let raw_values: Vec<CfRef> = pairs.iter().map(|(_, value)| value.0).collect();
        if raw_keys.iter().chain(&raw_values).any(|value| value.is_null()) {
            return Owned(std::ptr::null());
        }
        Owned(unsafe {
            CFDictionaryCreate(std::ptr::null(), raw_keys.as_ptr(), raw_values.as_ptr(), pairs.len() as isize, &raw const kCFTypeDictionaryKeyCallBacks, &raw const kCFTypeDictionaryValueCallBacks)
        })
    }

    fn waveform(tones: &[Tone]) -> Owned {
        let total = tones.iter().map(|tone| tone.delay + tone.ms).fold(0.0, f32::max);
        let items: Vec<Owned> = tones
            .iter()
            .map(|tone| {
                dictionary(&[
                    (c"Type", text(c"Sine")),
                    (c"Amplitude", number(tone.amp.into())),
                    (c"DurationMS", number(tone.ms.into())),
                    (c"DelayMS", number(tone.delay.into())),
                    (c"FrequencykHz", number(f64::from(tone.hz) / 1000.0)),
                ])
            })
            .collect();
        let raw: Vec<CfRef> = items.iter().map(|item| item.0).collect();
        if raw.iter().any(|item| item.is_null()) {
            return Owned(std::ptr::null());
        }
        let list = Owned(unsafe { CFArrayCreate(std::ptr::null(), raw.as_ptr(), raw.len() as isize, &raw const kCFTypeArrayCallBacks) });
        let base = dictionary(&[(c"Type", text(c"Gaussian")), (c"Amplitude", number(0.0)), (c"DurationMS", number(total.into()))]);
        dictionary(&[(c"BaseWaveform", base), (c"Tones", list)])
    }

    pub struct Prepared(Owned);

    impl Prepared {
        pub fn new(tones: &[Tone]) -> Option<Self> {
            let (create, _) = library()?.custom?;
            let shape = waveform(tones);
            if shape.0.is_null() {
                return None;
            }
            let actuation = Owned(unsafe { create(shape.0, 0) });
            (!actuation.0.is_null()).then_some(Self(actuation))
        }

        pub fn play(&self, level: f32) -> bool {
            let Some(library) = library() else { return false };
            let Some((_, play)) = library.custom else { return false };
            with_motors(library, |state| {
                let mut any = false;
                for &handle in &state.handles {
                    any |= unsafe { play(self.0.0, handle as CfRef, 0, level.clamp(0.0, 1.0), 0.0) } == 0;
                }
                any
            })
        }
    }

    pub fn play_tones(tones: &[Tone], level: f32) -> bool {
        Prepared::new(tones).is_some_and(|prepared| prepared.play(level))
    }

    pub fn actuate(kind: Haptic) -> bool {
        let Some(library) = library() else { return false };
        let id = match kind {
            Haptic::Light => WEAK,
            Haptic::Medium => MEDIUM,
            Haptic::Strong => STRONG,
        };
        with_motors(library, |state| fire(state, library, id))
    }

    fn with_motors(library: &Library, send: impl Fn(&Actuators) -> bool) -> bool {
        let mut state = ACTUATORS.lock().unwrap_or_else(PoisonError::into_inner);
        if send(&state) {
            return true;
        }
        // Trackpad débranché, éteint ou pas encore vu : on relit la liste, pas plus souvent que toutes les 5 s.
        if state.scanned.is_some_and(|at| at.elapsed() < RESCAN_GAP) {
            return false;
        }
        rescan(&mut state, library);
        send(&state)
    }

    /// Vrai si au moins un trackpad Force Touch est là pour vibrer.
    pub fn available() -> bool {
        let Some(library) = library() else { return false };
        let mut state = ACTUATORS.lock().unwrap_or_else(PoisonError::into_inner);
        if state.handles.is_empty() && state.scanned.is_none_or(|at| at.elapsed() >= RESCAN_GAP) {
            rescan(&mut state, library);
        }
        !state.handles.is_empty()
    }

    #[cfg(test)]
    mod tests {
        /// Fait réellement vibrer le trackpad : à lancer à la main (`cargo test -- --ignored`).
        #[test]
        #[ignore]
        fn trackpad_answers() {
            for kind in [super::Haptic::Light, super::Haptic::Medium, super::Haptic::Strong] {
                assert!(super::actuate(kind), "le moteur du trackpad n'a pas répondu");
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            for step in 1..=5 {
                let force = step as f32 / 5.0;
                let (tones, level) = crate::groove::Pulse::Kick(force).tones(1.0);
                assert!(super::play_tones(&tones, level), "vibration sur mesure refusée");
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            for hz in [262.0, 330.0, 392.0, 523.0, 784.0, 1047.0] {
                assert!(crate::trackpad::play(&[[hz, 1.0]], 140.0, 0.8), "note refusée");
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
        }
    }
}
