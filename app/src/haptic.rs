//! Retour haptique du trackpad Force Touch. Il n'existe que sur macOS : ailleurs la demande est ignorée.

use serde::Deserialize;

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Haptic {
    Light,
    Medium,
    Strong,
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
    use std::sync::OnceLock;

    use super::Haptic;

    type CfRef = *const c_void;
    type IoObject = u32;
    type Create = unsafe extern "C" fn(u64) -> CfRef;
    type Open = unsafe extern "C" fn(CfRef) -> i32;
    type Actuate = unsafe extern "C" fn(CfRef, i32, u32, f32, f32) -> i32;

    const LIBRARY: &CStr = c"/System/Library/PrivateFrameworks/MultitouchSupport.framework/MultitouchSupport";
    const DEVICE_CLASS: &CStr = c"AppleMultitouchDevice";
    const KEY_SUPPORTED: &CStr = c"ActuationSupported";
    const KEY_DEVICE_ID: &CStr = c"Multitouch ID";
    const UTF8: u32 = 0x0800_0100;
    const NUMBER_SINT64: isize = 4;
    // Numéros des secousses du moteur : clic faible, moyen, fort.
    const WEAK: i32 = 1;
    const MEDIUM: i32 = 4;
    const STRONG: i32 = 6;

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
    }

    // La poignée est gardée comme un entier pour pouvoir servir depuis le fil du moteur audio.
    struct Actuator {
        handle: usize,
        actuate: Actuate,
    }

    static ACTUATOR: OnceLock<Option<Actuator>> = OnceLock::new();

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

    /// L'identifiant du premier trackpad qui sait vibrer (interne, ou Magic Trackpad).
    fn device_id() -> Option<u64> {
        unsafe {
            let matching = IOServiceMatching(DEVICE_CLASS.as_ptr());
            if matching.is_null() {
                return None;
            }
            let mut iterator: IoObject = 0;
            if IOServiceGetMatchingServices(0, matching, &mut iterator) != 0 {
                return None;
            }
            let mut found = None;
            loop {
                let entry = IOIteratorNext(iterator);
                if entry == 0 {
                    break;
                }
                if found.is_none() {
                    let supported = property(entry, KEY_SUPPORTED).is_some_and(|value| {
                        let yes = CFGetTypeID(value) == CFBooleanGetTypeID() && CFBooleanGetValue(value) != 0;
                        CFRelease(value);
                        yes
                    });
                    if supported && let Some(value) = property(entry, KEY_DEVICE_ID) {
                        let mut id: i64 = 0;
                        if CFGetTypeID(value) == CFNumberGetTypeID() && CFNumberGetValue(value, NUMBER_SINT64, (&raw mut id).cast()) != 0 {
                            found = Some(id as u64);
                        }
                        CFRelease(value);
                    }
                }
                IOObjectRelease(entry);
            }
            IOObjectRelease(iterator);
            found
        }
    }

    fn open() -> Option<Actuator> {
        let device = device_id()?;
        unsafe {
            let library = libc::dlopen(LIBRARY.as_ptr(), libc::RTLD_LAZY);
            if library.is_null() {
                return None;
            }
            let symbol = |name: &CStr| {
                let address = libc::dlsym(library, name.as_ptr());
                (!address.is_null()).then_some(address)
            };
            let create: Create = std::mem::transmute(symbol(c"MTActuatorCreateFromDeviceID")?);
            let open: Open = std::mem::transmute(symbol(c"MTActuatorOpen")?);
            let actuate: Actuate = std::mem::transmute(symbol(c"MTActuatorActuate")?);
            let handle = create(device);
            if handle.is_null() || open(handle) != 0 {
                return None;
            }
            Some(Actuator { handle: handle as usize, actuate })
        }
    }

    pub fn actuate(kind: Haptic) -> bool {
        let Some(actuator) = ACTUATOR.get_or_init(open) else { return false };
        let id = match kind {
            Haptic::Light => WEAK,
            Haptic::Medium => MEDIUM,
            Haptic::Strong => STRONG,
        };
        unsafe { (actuator.actuate)(actuator.handle as CfRef, id, 0, 0.0, 0.0) == 0 }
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
        }
    }
}
