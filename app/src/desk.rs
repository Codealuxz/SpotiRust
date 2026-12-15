//! Ce qui vit hors de la fenêtre : le lecteur de la barre des menus (zone de notification sous Windows)
//! et les raccourcis clavier globaux, actifs même quand une autre app est au premier plan.

use std::collections::HashMap;
use std::sync::Arc;

use global_hotkey::hotkey::{Code, HotKey, Modifiers};
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
use serde::{Deserialize, Serialize};
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

/// Le logo de l'app, tiré de son SVG en gabarit noir sur transparent (44 px : la barre des menus en Retina).
const LOGO: &[u8] = include_bytes!("../assets/tray-logo.rgba");
const LOGO_SIZE: u32 = 44;
const TEXT_LIMIT: usize = 60;
const TOOLTIP_LIMIT: usize = 120;

pub const SHOW: &str = "show";
pub const QUIT: &str = "quit";

/// ⌃⌥ sur macOS, Ctrl+Alt sous Windows : une combinaison qu'aucune app courante ne prend en global.
const HOTKEYS: [(Code, &str); 6] = [
    (Code::Space, "toggle"),
    (Code::ArrowRight, "next"),
    (Code::ArrowLeft, "previous"),
    (Code::ArrowUp, "volumeUp"),
    (Code::ArrowDown, "volumeDown"),
    (Code::KeyL, "like"),
];

#[derive(Deserialize, Clone, Copy)]
pub struct DeskConfig {
    pub tray: bool,
    pub hotkeys: bool,
}

/// Ce qui joue : sert au menu, à l'info-bulle et au mini-lecteur qui s'ouvre sous l'icône.
#[derive(Deserialize, Serialize, Clone, Default)]
pub struct TrayState {
    title: String,
    artist: String,
    playing: bool,
    liked: bool,
    #[serde(default)]
    cover: String,
    #[serde(default)]
    position: f64,
    #[serde(default)]
    duration: f64,
}

/// Rectangle de l'icône, en pixels physiques : le mini-lecteur s'ouvre juste en dessous.
#[derive(Clone, Copy)]
pub struct IconRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub enum DeskSignal {
    Action(String),
    Popup(IconRect),
}

struct Tray {
    icon: TrayIcon,
    title: MenuItem,
    artist: MenuItem,
    toggle: MenuItem,
    like: MenuItem,
}

pub struct Desk {
    tray: Option<Tray>,
    /// L'icône voulue dans les réglages, et celle gardée de force tant que la fenêtre est cachée par la croix.
    wanted_tray: bool,
    held: bool,
    hotkeys: Option<GlobalHotKeyManager>,
    keys: Vec<HotKey>,
}

/// Les deux sources d'événements remontent par la même fonction : l'action à jouer, en texte.
pub fn listen(send: Arc<dyn Fn(DeskSignal) + Send + Sync>) {
    let menu_send = send.clone();
    MenuEvent::set_event_handler(Some(Arc::new(move |event: MenuEvent| menu_send(DeskSignal::Action(event.id.0.clone())))));
    let tray_send = send.clone();
    // Clic gauche : le mini-lecteur ; le clic droit garde le menu natif.
    TrayIconEvent::set_event_handler(Some(move |event: TrayIconEvent| {
        match event {
            TrayIconEvent::Click { rect, button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => {
                tray_send(DeskSignal::Popup(IconRect { x: rect.position.x, y: rect.position.y, width: f64::from(rect.size.width), height: f64::from(rect.size.height) }));
            }
            // Double-clic sur l'icône de Windows : la fenêtre revient, comme dans les autres apps de la zone de notification.
            TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } => tray_send(DeskSignal::Action(SHOW.to_string())),
            _ => {}
        }
    }));
    let actions: HashMap<u32, &'static str> = HOTKEYS.iter().map(|(code, action)| (hotkey(*code).id(), *action)).collect();
    GlobalHotKeyEvent::set_event_handler(Some(move |event: GlobalHotKeyEvent| {
        if event.state == HotKeyState::Pressed
            && let Some(action) = actions.get(&event.id)
        {
            send(DeskSignal::Action((*action).to_string()));
        }
    }));
}

fn hotkey(code: Code) -> HotKey {
    HotKey::new(Some(Modifiers::CONTROL | Modifiers::ALT), code)
}

fn clip(text: &str, limit: usize) -> String {
    let clipped: String = text.chars().take(limit).collect();
    if clipped.chars().count() < text.chars().count() { format!("{clipped}…") } else { clipped }
}

fn logo_icon() -> Result<Icon, String> {
    // Sur macOS le gabarit est teinté par le système ; sous Windows, la barre des tâches est sombre par défaut : le logo passe en blanc.
    let pixels = if cfg!(target_os = "macos") {
        LOGO.to_vec()
    } else {
        LOGO.chunks_exact(4).flat_map(|pixel| [255, 255, 255, pixel[3]]).collect()
    };
    Icon::from_rgba(pixels, LOGO_SIZE, LOGO_SIZE).map_err(|error| error.to_string())
}

fn build_tray() -> Result<Tray, String> {
    let title = MenuItem::new("Rien en lecture", false, None);
    let artist = MenuItem::new("", false, None);
    let toggle = MenuItem::with_id("toggle", "Lecture", true, None);
    let like = MenuItem::with_id("like", "Ajouter aux Titres likés", true, None);
    let menu = Menu::new();
    menu.append_items(&[
        &title,
        &artist,
        &PredefinedMenuItem::separator(),
        &toggle,
        &MenuItem::with_id("next", "Titre suivant", true, None),
        &MenuItem::with_id("previous", "Titre précédent", true, None),
        &like,
        &PredefinedMenuItem::separator(),
        &MenuItem::with_id(SHOW, "Afficher SpotiRust", true, None),
        &MenuItem::with_id(QUIT, "Quitter SpotiRust", true, None),
    ])
    .map_err(|error| error.to_string())?;
    let builder = TrayIconBuilder::new().with_menu(Box::new(menu)).with_menu_on_left_click(false);
    #[cfg(target_os = "macos")]
    let builder = builder.with_icon_templated(logo_icon()?);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.with_icon(logo_icon()?);
    let icon = builder
        .with_tooltip(crate::config::APP_NAME)
        .build()
        .map_err(|error| error.to_string())?;
    Ok(Tray { icon, title, artist, toggle, like })
}

impl Desk {
    pub fn new() -> Self {
        Self { tray: None, wanted_tray: false, held: false, hotkeys: None, keys: Vec::new() }
    }

    /// Appelée depuis la boucle d'événements : macOS exige l'icône et les raccourcis sur le fil principal.
    pub fn configure(&mut self, config: DeskConfig) {
        self.wanted_tray = config.tray;
        self.apply_tray();
        if config.hotkeys == !self.keys.is_empty() {
            return;
        }
        if !config.hotkeys {
            if let Some(manager) = &self.hotkeys
                && let Err(error) = manager.unregister_all(&self.keys)
            {
                eprintln!("[raccourcis] retrait impossible : {error}");
            }
            self.keys.clear();
            return;
        }
        if self.hotkeys.is_none() {
            match GlobalHotKeyManager::new() {
                Ok(manager) => self.hotkeys = Some(manager),
                Err(error) => {
                    eprintln!("[raccourcis] indisponibles : {error}");
                    return;
                }
            }
        }
        let Some(manager) = &self.hotkeys else { return };
        for (code, action) in HOTKEYS {
            let key = hotkey(code);
            // Une combinaison déjà prise par une autre app est sautée, les autres restent actives.
            match manager.register(key) {
                Ok(()) => self.keys.push(key),
                Err(error) => eprintln!("[raccourcis] {action} non enregistré : {error}"),
            }
        }
    }

    fn apply_tray(&mut self) {
        match (self.wanted_tray || self.held, self.tray.is_some()) {
            (true, false) => match build_tray() {
                Ok(tray) => self.tray = Some(tray),
                Err(error) => eprintln!("[barre] icône impossible : {error}"),
            },
            (false, true) => self.tray = None,
            _ => {}
        }
    }

    /// La fenêtre se cache dans la zone de notification : l'icône reste, même coupée dans les réglages,
    /// pour qu'on puisse toujours la rouvrir. `false` si l'icône n'a pas pu être créée.
    #[cfg(windows)]
    pub fn hold(&mut self) -> bool {
        self.held = true;
        self.apply_tray();
        self.tray.is_some()
    }

    #[cfg(windows)]
    pub fn release(&mut self) {
        self.held = false;
        self.apply_tray();
    }

    pub fn update(&self, state: &TrayState) {
        let Some(tray) = &self.tray else { return };
        let playing = !state.title.is_empty();
        tray.title.set_text(if playing { clip(&state.title, TEXT_LIMIT) } else { "Rien en lecture".into() });
        tray.artist.set_text(clip(&state.artist, TEXT_LIMIT));
        tray.toggle.set_text(if state.playing { "Pause" } else { "Lecture" });
        tray.like.set_text(if state.liked { "Retirer des Titres likés" } else { "Ajouter aux Titres likés" });
        tray.like.set_enabled(playing);
        let tooltip = if playing { clip(&format!("{} · {}", state.title, state.artist), TOOLTIP_LIMIT) } else { crate::config::APP_NAME.into() };
        if let Err(error) = tray.icon.set_tooltip(Some(tooltip)) {
            eprintln!("[barre] info-bulle : {error}");
        }
    }
}
