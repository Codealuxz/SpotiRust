//! Mini-lecteur qui s'ouvre sous l'icône de la barre des menus : une petite fenêtre sans bordure avec sa propre vue web,
//! créée au premier clic puis seulement cachée. Ses boutons repassent par les actions de la barre des menus.

use std::time::{Duration, Instant};

use serde::Deserialize;
use tao::dpi::{LogicalSize, PhysicalPosition};
use tao::event_loop::{EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Window, WindowBuilder, WindowId};
use wry::{WebView, WebViewBuilder};

use crate::desk::IconRect;

const SIZE: (f64, f64) = (340.0, 168.0);
const GAP: f64 = 6.0;
const EDGE: f64 = 8.0;
/// Un clic sur l'icône quand le lecteur est ouvert lui fait d'abord perdre le focus : ce clic-là le referme, il ne le rouvre pas.
const REOPEN_GUARD: Duration = Duration::from_millis(350);
const ACTIONS: [&str; 7] = ["toggle", "next", "previous", "like", "show", "mini-ready", "mini-close"];

#[derive(Deserialize)]
struct Message {
    action: String,
}

pub struct Mini {
    window: Window,
    view: WebView,
    hidden_at: Option<Instant>,
}

impl Mini {
    pub fn new<T: 'static>(target: &EventLoopWindowTarget<T>, url: &str, proxy: EventLoopProxy<T>, wrap: fn(String) -> T) -> Result<Self, String> {
        let builder = WindowBuilder::new()
            .with_title("SpotiRust")
            .with_decorations(false)
            .with_transparent(true)
            .with_resizable(false)
            .with_always_on_top(true)
            .with_visible(false)
            .with_visible_on_all_workspaces(true)
            .with_inner_size(LogicalSize::new(SIZE.0, SIZE.1));
        #[cfg(windows)]
        let builder = {
            use tao::platform::windows::WindowBuilderExtWindows;
            builder.with_skip_taskbar(true)
        };
        let window = builder.build(target).map_err(|error| error.to_string())?;
        let origin = url.to_string();
        let view = WebViewBuilder::new()
            .with_url(url)
            .with_transparent(true)
            .with_ipc_handler(move |request| {
                if !request.uri().to_string().starts_with(&origin) {
                    return;
                }
                let Ok(message) = serde_json::from_str::<Message>(request.body()) else { return };
                if ACTIONS.contains(&message.action.as_str()) {
                    // La boucle d'événements arrêtée, l'app se ferme : l'action n'a plus de destinataire.
                    let _ = proxy.send_event(wrap(message.action));
                }
            })
            .build(&window)
            .map_err(|error| error.to_string())?;
        Ok(Self { window, view, hidden_at: None })
    }

    pub fn is(&self, id: WindowId) -> bool {
        self.window.id() == id
    }

    pub fn hide(&mut self) {
        if self.window.is_visible() {
            self.window.set_visible(false);
            self.hidden_at = Some(Instant::now());
        }
    }

    /// Ouvre sous l'icône (au-dessus si l'icône est en bas d'écran, comme sous Windows), ou referme.
    pub fn toggle(&mut self, rect: IconRect, state: Option<&str>) {
        if self.window.is_visible() {
            self.hide();
            return;
        }
        if self.hidden_at.is_some_and(|at| at.elapsed() < REOPEN_GUARD) {
            return;
        }
        let scale = self.window.scale_factor();
        let (width, height) = (SIZE.0 * scale, SIZE.1 * scale);
        let mut x = rect.x + rect.width / 2.0 - width / 2.0;
        let mut y = rect.y + rect.height + GAP * scale;
        if let Some(monitor) = self.window.available_monitors().find(|monitor| {
            let (position, size) = (monitor.position(), monitor.size());
            rect.x >= f64::from(position.x) && rect.x < f64::from(position.x) + f64::from(size.width) && rect.y >= f64::from(position.y) && rect.y < f64::from(position.y) + f64::from(size.height)
        }) {
            let (position, size) = (monitor.position(), monitor.size());
            let (left, top) = (f64::from(position.x), f64::from(position.y));
            let (right, bottom) = (left + f64::from(size.width), top + f64::from(size.height));
            if y + height > bottom {
                y = rect.y - height - GAP * scale;
            }
            x = x.clamp(left + EDGE * scale, (right - width - EDGE * scale).max(left));
            y = y.max(top);
        }
        self.window.set_outer_position(PhysicalPosition::new(x, y));
        if let Some(state) = state {
            self.push(state);
        }
        self.window.set_visible(true);
        self.window.set_focus();
    }

    pub fn push(&self, state: &str) {
        if let Err(error) = self.view.evaluate_script(&format!("window.__mini && window.__mini({state})")) {
            eprintln!("[mini] {error}");
        }
    }
}
