//! Linux : pas d'étiquette native, la page n'en demande pas.

use super::ToastContent;

pub struct Surface;

impl Surface {
    pub fn build() -> Option<Self> {
        None
    }

    pub fn fill(&self, _content: &ToastContent, _animated: bool) {}
    pub fn enter(&self) {}
    pub fn leave(&self) {}
    pub fn park(&self) {}
    pub fn flip_out(&self) {}
    pub fn flip_in(&self) {}
    pub fn dim(&self, _hovered: bool) {}

    pub fn pointer_probe(&self) -> impl Fn() -> bool + Send + 'static {
        || false
    }
}
