//! Étiquette « titre en cours » collée au bord droit de l'écran : une petite fenêtre native, sans vue web,
//! donc sans processus ni mémoire supplémentaires. Ce fichier décide quand elle paraît ; le dessin est propre à chaque système.

// Sous Linux la surface est vide : la logique reste compilée sans jamais rien afficher.
#![cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

use serde::Deserialize;

#[cfg(target_os = "macos")]
#[path = "toast_mac.rs"]
mod surface;
#[cfg(windows)]
#[path = "toast_win.rs"]
mod surface;
#[cfg(not(any(target_os = "macos", windows)))]
#[path = "toast_none.rs"]
mod surface;

use surface::Surface;

const CARD_HEIGHT: f64 = 64.0;
/// La largeur suit le texte, entre ces deux bornes.
const CARD_WIDTHS: (f64, f64) = (148.0, 340.0);
/// Marge transparente autour de la carte : la place de son ombre.
const SHADOW_ROOM: f64 = 18.0;
const TOP_MARGIN: f64 = 10.0;
const COVER: f64 = 44.0;
const COVER_INSET: f64 = 10.0;
const COVER_RADIUS: f64 = 10.0;
const CARD_RADIUS: f64 = 18.0;
const TEXT_LEFT: f64 = 66.0;
const TEXT_RIGHT: f64 = 18.0;
const TITLE_SIZE: f64 = 13.0;
const ARTIST_SIZE: f64 = 12.0;
const LINE_HEIGHT: f64 = 18.0;
const TEXT_LIMIT: usize = 120;

const STAY: Duration = Duration::from_millis(3000);
const ENTER_SECONDS: f64 = 0.32;
const LEAVE_SECONDS: f64 = 0.24;
const HOVER_SECONDS: f64 = 0.16;
const FLIP_OUT_SECONDS: f64 = 0.14;
const FLIP_IN_SECONDS: f64 = 0.24;
const RESIZE_SECONDS: f64 = 0.28;
const TEXT_SWAP_SECONDS: f64 = 0.22;
const HOVER_OPACITY: f32 = 0.08;
const HOVER_POLL: Duration = Duration::from_millis(110);

const CARD_COLOR: (f64, f64, f64, f64) = (0.094, 0.106, 0.122, 0.97);
const BORDER_COLOR: (f64, f64, f64, f64) = (1.0, 1.0, 1.0, 0.09);
const COVER_COLOR: (f64, f64, f64, f64) = (0.13, 0.145, 0.165, 1.0);
const TITLE_COLOR: (f64, f64, f64, f64) = (0.957, 0.965, 0.945, 1.0);
const ARTIST_COLOR: (f64, f64, f64, f64) = (0.62, 0.65, 0.69, 1.0);

#[derive(Deserialize, Clone, Copy)]
pub struct ToastConfig {
    pub enabled: bool,
    pub pinned: bool,
    #[serde(rename = "avoidFront")]
    pub avoid_front: bool,
}

pub struct ToastContent {
    pub order: u64,
    pub title: String,
    pub artist: String,
    pub image: Option<Vec<u8>>,
    /// Affichée même si l'app est au premier plan : le bouton « Tester » des réglages.
    pub force: bool,
}

pub enum ToastEvent {
    Config(ToastConfig),
    Show(ToastContent),
    Clear,
    Expire(u64),
    FlipMiddle,
    Parked(u64),
    Hover(bool),
}

pub struct Toast {
    notify: Arc<dyn Fn(ToastEvent) + Send + Sync>,
    surface: Option<Surface>,
    config: ToastConfig,
    has_content: bool,
    expired: bool,
    forced: bool,
    front: bool,
    shown: bool,
    hovered: bool,
    flipping: Option<ToastContent>,
    last_order: u64,
    stay: u64,
    watch: Arc<AtomicU64>,
}

fn later(notify: &Arc<dyn Fn(ToastEvent) + Send + Sync>, wait: Duration, event: ToastEvent) {
    let notify = notify.clone();
    thread::spawn(move || {
        thread::sleep(wait);
        notify(event);
    });
}

fn clean(text: &str) -> String {
    text.chars().filter(|character| !character.is_control()).take(TEXT_LIMIT).collect()
}

impl Toast {
    pub fn new(notify: impl Fn(ToastEvent) + Send + Sync + 'static) -> Self {
        Self {
            notify: Arc::new(notify),
            surface: None,
            config: ToastConfig { enabled: true, pinned: false, avoid_front: false },
            has_content: false,
            expired: false,
            forced: false,
            front: true,
            shown: false,
            hovered: false,
            flipping: None,
            last_order: 0,
            stay: 0,
            watch: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn set_front(&mut self, front: bool) {
        self.front = front;
        self.refresh();
    }

    pub fn handle(&mut self, event: ToastEvent) {
        match event {
            ToastEvent::Config(config) => {
                self.config = config;
                if !config.enabled {
                    self.has_content = false;
                }
                self.refresh();
            }
            ToastEvent::Show(content) => self.show(content),
            ToastEvent::Clear => {
                self.has_content = false;
                self.refresh();
            }
            ToastEvent::Expire(stay) => {
                if stay == self.stay && !self.config.pinned {
                    self.expired = true;
                    self.forced = false;
                    self.refresh();
                }
            }
            ToastEvent::FlipMiddle => {
                if let (Some(content), Some(surface)) = (self.flipping.take(), &self.surface) {
                    surface.fill(&content, true);
                    surface.flip_in();
                }
            }
            ToastEvent::Parked(stay) => {
                if stay == self.stay
                    && !self.shown
                    && let Some(surface) = &self.surface
                {
                    surface.park();
                }
            }
            ToastEvent::Hover(hovered) => {
                self.hovered = hovered;
                if self.shown
                    && let Some(surface) = &self.surface
                {
                    surface.dim(hovered);
                }
            }
        }
    }

    fn show(&mut self, content: ToastContent) {
        // Une pochette lente à venir ne doit pas remplacer le titre suivant, déjà affiché.
        if !self.config.enabled || content.order < self.last_order {
            return;
        }
        self.last_order = content.order;
        if self.surface.is_none() {
            self.surface = Surface::build();
        }
        let Some(surface) = &self.surface else { return };
        self.has_content = true;
        self.expired = false;
        self.forced = content.force;
        self.stay += 1;
        if !self.config.pinned {
            later(&self.notify, STAY, ToastEvent::Expire(self.stay));
        }
        if self.shown {
            // Déjà à l'écran : la pochette se retourne comme dans l'app, et change d'image sur la tranche.
            if self.flipping.replace(content).is_none() {
                surface.flip_out();
                later(&self.notify, Duration::from_secs_f64(FLIP_OUT_SECONDS), ToastEvent::FlipMiddle);
            }
            return;
        }
        surface.fill(&content, false);
        self.refresh();
    }

    fn refresh(&mut self) {
        let Some(surface) = &self.surface else { return };
        let wanted = self.has_content
            && self.config.enabled
            && (self.config.pinned || !self.expired)
            && !(self.config.avoid_front && self.front && !self.forced);
        if wanted == self.shown {
            return;
        }
        self.shown = wanted;
        let watch = self.watch.fetch_add(1, Ordering::SeqCst) + 1;
        if wanted {
            self.hovered = false;
            surface.enter();
            self.watch_pointer(watch, surface.pointer_probe());
        } else {
            surface.leave();
            later(&self.notify, Duration::from_secs_f64(LEAVE_SECONDS + 0.05), ToastEvent::Parked(self.stay));
        }
    }

    /// La fenêtre ignore la souris, donc le système ne signale aucun survol : un fil le mesure tant que
    /// la pastille est visible, et ne réveille l'interface que lorsque l'état change.
    fn watch_pointer(&self, watch: u64, pointer_inside: impl Fn() -> bool + Send + 'static) {
        let current = self.watch.clone();
        let notify = self.notify.clone();
        thread::spawn(move || {
            let mut inside = false;
            while current.load(Ordering::SeqCst) == watch {
                let over = pointer_inside();
                if over != inside {
                    inside = over;
                    notify(ToastEvent::Hover(over));
                }
                thread::sleep(HOVER_POLL);
            }
        });
    }
}
