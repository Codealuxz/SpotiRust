//! # Kit des plugins d'effets SpotiRust
//!
//! Un effet est un type qui implémente [`Effect`], exporté avec [`export_effect!`] et compilé pour
//! `wasm32-unknown-unknown`. SpotiRust le charge dans son moteur audio, construit ses réglages à partir
//! de [`Effect::params`] et lui fait traiter le son par blocs de [`BLOCK_FRAMES`] trames stéréo.
//!
//! ```ignore
//! use spotirust_plugin::prelude::*;
//!
//! #[derive(Default)]
//! struct Gain { gain: f32 }
//!
//! impl Effect for Gain {
//!     fn params() -> Vec<Param> {
//!         vec![Param::new("gain", "Gain").range(-24.0, 12.0).default(0.0).unit("dB")]
//!     }
//!     fn set(&mut self, id: &str, value: f32) {
//!         if id == "gain" { self.gain = db_to_gain(value); }
//!     }
//!     fn process(&mut self, [left, right]: [f32; 2]) -> [f32; 2] {
//!         [left * self.gain, right * self.gain]
//!     }
//! }
//!
//! export_effect!(Gain);
//! ```

pub mod dsp;
mod param;

pub use param::{Output, Param, ParamKind};

/// Version de l'interface entre SpotiRust et les plugins. Un plugin d'une autre version est refusé.
pub const ABI_VERSION: i32 = 1;

/// Nombre maximal de trames stéréo confiées à [`Effect::process_block`] en un appel.
pub const BLOCK_FRAMES: usize = 256;

/// Un effet audio. SpotiRust crée une instance avec [`Default`], appelle [`Effect::prepare`] avec la fréquence
/// d'échantillonnage, puis [`Effect::set`] pour chaque réglage avant le premier bloc.
pub trait Effect: Default + 'static {
    /// Les réglages affichés dans SpotiRust, dans cet ordre. Appelé une seule fois au chargement.
    fn params() -> Vec<Param>;

    /// Un réglage a changé. `id` est celui donné à [`Param::new`], `value` est déjà bornée.
    fn set(&mut self, id: &str, value: f32);

    /// Appelé au chargement et à chaque changement de sortie audio.
    fn prepare(&mut self, sample_rate: f32) {
        let _ = sample_rate;
    }

    /// Vide les mémoires internes (échos, filtres) : appelé quand la lecture saute ou que l'effet est réactivé.
    fn reset(&mut self) {}

    /// Traite une trame stéréo `[gauche, droite]`. Les valeurs vont de -1 à 1.
    fn process(&mut self, frame: [f32; 2]) -> [f32; 2];

    /// Traite un bloc entier. Par défaut, appelle [`Effect::process`] sur chaque trame ;
    /// à redéfinir pour les effets qui travaillent par blocs (analyse, FFT).
    fn process_block(&mut self, frames: &mut [[f32; 2]]) {
        for frame in frames.iter_mut() {
            *frame = self.process(*frame);
        }
    }

    /// Les valeurs que l'effet publie pour l'interface (spectre, tempo…). Aucune par défaut.
    fn outputs() -> Vec<Output> {
        Vec::new()
    }

    /// Écrit les sorties, dans l'ordre de [`Effect::outputs`]. Appelé après chaque bloc.
    fn publish(&mut self, values: &mut [f32]) {
        let _ = values;
    }
}

pub mod prelude {
    pub use crate::dsp::*;
    pub use crate::{Effect, Output, Param, ParamKind, export_effect};
}

#[doc(hidden)]
pub mod __private {
    use super::{BLOCK_FRAMES, Effect, Param};
    use std::cell::UnsafeCell;

    pub struct Host<E: Effect> {
        pub effect: E,
        pub params: Vec<Param>,
        pub describe: String,
        pub buffer: [[f32; 2]; BLOCK_FRAMES],
        pub outputs: Vec<f32>,
    }

    /// Le module WebAssembly n'a qu'un fil : l'instance unique n'est jamais partagée.
    pub struct Slot<E: Effect>(pub UnsafeCell<Option<Host<E>>>);
    unsafe impl<E: Effect> Sync for Slot<E> {}

    impl<E: Effect> Slot<E> {
        pub const fn new() -> Self {
            Self(UnsafeCell::new(None))
        }

        #[allow(clippy::mut_from_ref)]
        pub fn host(&self) -> &mut Host<E> {
            // SAFETY: un seul fil dans le module WebAssembly, et l'hôte n'appelle jamais deux exports à la fois.
            let slot = unsafe { &mut *self.0.get() };
            slot.get_or_insert_with(|| {
                let params = E::params();
                let outputs = E::outputs();
                let describe = super::param::describe(&params, &outputs);
                let mut effect = E::default();
                for param in &params {
                    effect.set(param.id, param.default);
                }
                Host { effect, params, describe, buffer: [[0.0; 2]; BLOCK_FRAMES], outputs: vec![0.0; outputs.len()] }
            })
        }
    }

    pub fn pack(pointer: *const u8, length: usize) -> i64 {
        ((pointer as i64) << 32) | length as i64
    }
}

/// Exporte un type [`Effect`] pour SpotiRust. À appeler une seule fois, à la racine de la crate.
#[macro_export]
macro_rules! export_effect {
    ($effect:ty) => {
        static SPOTIRUST_EFFECT: $crate::__private::Slot<$effect> = $crate::__private::Slot::new();

        #[unsafe(no_mangle)]
        pub extern "C" fn spotirust_abi() -> i32 {
            $crate::ABI_VERSION
        }

        #[unsafe(no_mangle)]
        pub extern "C" fn spotirust_describe() -> i64 {
            let host = SPOTIRUST_EFFECT.host();
            $crate::__private::pack(host.describe.as_ptr(), host.describe.len())
        }

        #[unsafe(no_mangle)]
        pub extern "C" fn spotirust_buffer() -> i32 {
            SPOTIRUST_EFFECT.host().buffer.as_ptr() as i32
        }

        #[unsafe(no_mangle)]
        pub extern "C" fn spotirust_prepare(sample_rate: f32) {
            $crate::Effect::prepare(&mut SPOTIRUST_EFFECT.host().effect, sample_rate);
        }

        #[unsafe(no_mangle)]
        pub extern "C" fn spotirust_reset() {
            $crate::Effect::reset(&mut SPOTIRUST_EFFECT.host().effect);
        }

        #[unsafe(no_mangle)]
        pub extern "C" fn spotirust_set(index: i32, value: f32) {
            let host = SPOTIRUST_EFFECT.host();
            if let Some(param) = host.params.get(index as usize) {
                let value = param.clamp(value);
                $crate::Effect::set(&mut host.effect, param.id, value);
            }
        }

        #[unsafe(no_mangle)]
        pub extern "C" fn spotirust_process(frames: i32) {
            let host = SPOTIRUST_EFFECT.host();
            let frames = (frames.max(0) as usize).min($crate::BLOCK_FRAMES);
            $crate::Effect::process_block(&mut host.effect, &mut host.buffer[..frames]);
            if !host.outputs.is_empty() {
                $crate::Effect::publish(&mut host.effect, &mut host.outputs);
            }
        }

        #[unsafe(no_mangle)]
        pub extern "C" fn spotirust_outputs() -> i32 {
            SPOTIRUST_EFFECT.host().outputs.as_ptr() as i32
        }
    };
}
