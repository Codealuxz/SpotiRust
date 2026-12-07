//! Linux : pas encore de capture du son d'une app. Le moteur se compile pour que l'app tourne, sans effets.

use std::sync::Arc;

use crate::EngineError;
use crate::engine::Shared;

pub(crate) struct Backend;

impl Backend {
    pub(crate) fn start(_pids: &[i32], _shared: &Arc<Shared>) -> Result<Self, EngineError> {
        Err(EngineError::Unsupported("capture du son des apps pas encore prise en charge sous Linux".into()))
    }
}

/// L'app elle-même : le démarrage échoue alors franchement (« non pris en charge ») au lieu d'attendre du son.
pub fn find_audio_pids(app_pid: i32) -> Vec<i32> {
    vec![app_pid]
}

pub fn restore_app_volume(_app_pid: i32) -> bool {
    true
}
