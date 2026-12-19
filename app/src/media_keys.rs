//! Touches média de macOS pendant que le lecteur Spotify est déchargé : sans lecteur, WebKit rend la main
//! et macOS envoie la touche Lecture à Apple Music. On garde ici la place d'app « en lecture », en pause.

use std::ptr::NonNull;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObjectProtocol, ProtocolObject};
use objc2_foundation::{NSActivityOptions, NSDictionary, NSNumber, NSProcessInfo, NSString};
use objc2_media_player::{
    MPMediaItemPropertyArtist, MPMediaItemPropertyTitle, MPNowPlayingInfoCenter, MPNowPlayingInfoPropertyPlaybackRate, MPNowPlayingPlaybackState,
    MPRemoteCommand, MPRemoteCommandCenter, MPRemoteCommandEvent, MPRemoteCommandHandlerStatus,
};
use serde::Deserialize;

/// Sans cela, macOS endort l'app en arrière-plan (App Nap) et la première touche média attend son réveil.
/// Le Mac, lui, peut toujours se mettre en veille. L'activité dure tant que la valeur rendue est gardée.
pub fn stay_responsive() -> Retained<ProtocolObject<dyn NSObjectProtocol>> {
    NSProcessInfo::processInfo().beginActivityWithOptions_reason(
        NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
        &NSString::from_str("Touches média et lecture en arrière-plan"),
    )
}

#[derive(Deserialize)]
pub struct Hold {
    on: bool,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: String,
}

pub struct MediaKeys {
    targets: Vec<(Retained<MPRemoteCommand>, Retained<AnyObject>)>,
}

impl MediaKeys {
    pub fn new() -> Self {
        Self { targets: Vec::new() }
    }

    /// Appelée sur le fil principal. `act` reçoit l'action du raccourci : toggle, next, previous.
    pub fn apply(&mut self, hold: &Hold, act: impl Fn(&'static str) + Clone + 'static) {
        if hold.on { self.take(hold, act) } else { self.release() }
    }

    fn take(&mut self, hold: &Hold, act: impl Fn(&'static str) + Clone + 'static) {
        unsafe {
            let center = MPRemoteCommandCenter::sharedCommandCenter();
            if self.targets.is_empty() {
                let commands = [
                    (center.togglePlayPauseCommand(), "toggle"),
                    (center.playCommand(), "toggle"),
                    (center.pauseCommand(), "toggle"),
                    (center.nextTrackCommand(), "next"),
                    (center.previousTrackCommand(), "previous"),
                ];
                for (command, action) in commands {
                    let act = act.clone();
                    let block = RcBlock::new(move |_event: NonNull<MPRemoteCommandEvent>| {
                        act(action);
                        MPRemoteCommandHandlerStatus::Success
                    });
                    command.setEnabled(true);
                    let target = command.addTargetWithHandler(&block);
                    self.targets.push((command, target));
                }
            }
            let keys: [&NSString; 3] = [MPMediaItemPropertyTitle, MPMediaItemPropertyArtist, MPNowPlayingInfoPropertyPlaybackRate];
            let title = NSString::from_str(if hold.title.is_empty() { crate::config::APP_NAME } else { &hold.title });
            let artist = NSString::from_str(&hold.artist);
            let rate = NSNumber::new_f64(0.0);
            let values: [&AnyObject; 3] = [&title, &artist, &rate];
            let info = NSDictionary::from_slices(&keys, &values);
            let now_playing = MPNowPlayingInfoCenter::defaultCenter();
            now_playing.setNowPlayingInfo(Some(&info));
            now_playing.setPlaybackState(MPNowPlayingPlaybackState::Paused);
        }
    }

    /// Le lecteur est revenu : WebKit reprend les touches, on s'efface pour ne pas doubler chaque commande.
    fn release(&mut self) {
        if self.targets.is_empty() {
            return;
        }
        unsafe {
            for (command, target) in self.targets.drain(..) {
                command.removeTarget(Some(&target));
            }
            let now_playing = MPNowPlayingInfoCenter::defaultCenter();
            now_playing.setNowPlayingInfo(None);
            now_playing.setPlaybackState(MPNowPlayingPlaybackState::Stopped);
        }
    }
}
