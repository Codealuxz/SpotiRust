//! macOS : l'étiquette est une petite fenêtre native dessinée en calques Core Animation, sans vue web.

use std::f64::consts::FRAC_PI_2;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{AllocAnyThread, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSBackingStoreType, NSColor, NSEvent, NSFont, NSImage, NSPanel, NSScreen, NSStatusWindowLevel,
    NSWindowCollectionBehavior, NSWindowStyleMask,
};
use objc2_core_foundation::{CFType, CGPoint, CGRect, CGSize};
use objc2_foundation::{NSData, NSNumber, NSObjectNSKeyValueCoding, NSString};
use objc2_quartz_core::{
    CABasicAnimation, CACornerMask, CALayer, CAMediaTiming, CAMediaTimingFunction, CATextLayer, CATransaction,
    CATransform3DIdentity, kCAGravityResizeAspectFill, kCAMediaTimingFunctionEaseIn,
    kCAMediaTimingFunctionEaseOut, kCATruncationEnd,
};

use super::{
    ARTIST_COLOR, ARTIST_SIZE, BORDER_COLOR, CARD_COLOR, CARD_HEIGHT, CARD_RADIUS, CARD_WIDTHS, COVER, COVER_COLOR, COVER_INSET,
    COVER_RADIUS, ENTER_SECONDS, FLIP_IN_SECONDS, FLIP_OUT_SECONDS, HOVER_OPACITY, HOVER_SECONDS, LEAVE_SECONDS, LINE_HEIGHT,
    RESIZE_SECONDS, SHADOW_ROOM, TEXT_LEFT, TEXT_RIGHT, TEXT_SWAP_SECONDS, TITLE_COLOR, TITLE_SIZE, TOP_MARGIN, ToastContent, clean,
};

// Lignes de base des textes, comptées depuis le bas de la carte comme le fait Core Animation.
const TITLE_BASE: f64 = 33.0;
const ARTIST_BASE: f64 = 14.0;
/// Assez pour sortir entièrement de l'écran par la droite.
const SLIDE: f64 = CARD_WIDTHS.1 + SHADOW_ROOM;
const PERSPECTIVE: f64 = -1.0 / 520.0;

const KEY_OPACITY: &str = "opacity";
const KEY_SLIDE: &str = "transform.translation.x";
const KEY_FLIP: &str = "transform.rotation.y";

pub struct Surface {
    panel: Retained<NSPanel>,
    card: Retained<CALayer>,
    cover: Retained<CALayer>,
    title: Retained<CATextLayer>,
    artist: Retained<CATextLayer>,
    /// Bord droit et bas de la carte à l'écran, pour savoir si le pointeur est dessus.
    corner: CGPoint,
    /// Bord gauche de la carte à l'écran : il bouge avec la largeur, et le fil du survol le lit.
    left: Arc<AtomicU64>,
}

fn color((red, green, blue, alpha): (f64, f64, f64, f64)) -> Retained<objc2_core_graphics::CGColor> {
    NSColor::colorWithSRGBRed_green_blue_alpha(red, green, blue, alpha).CGColor()
}

fn rect(x: f64, y: f64, width: f64, height: f64) -> CGRect {
    CGRect::new(CGPoint::new(x, y), CGSize::new(width, height))
}

fn text_layer(base: f64, size: f64, bold: bool, tint: (f64, f64, f64, f64), scale: f64) -> Retained<CATextLayer> {
    let layer = CATextLayer::new();
    let font = if bold { NSFont::boldSystemFontOfSize(size) } else { NSFont::systemFontOfSize(size) };
    // NSFont et CTFont sont le même objet (pont sans frais) : le calque de texte attend le second.
    let font: &CFType = unsafe { &*Retained::as_ptr(&font).cast::<CFType>() };
    unsafe { layer.setFont(Some(font)) };
    layer.setFontSize(size);
    layer.setForegroundColor(Some(&color(tint)));
    layer.setTruncationMode(unsafe { kCATruncationEnd });
    layer.setContentsScale(scale);
    layer.setFrame(rect(TEXT_LEFT, base, CARD_WIDTHS.1 - TEXT_LEFT - TEXT_RIGHT, LINE_HEIGHT));
    layer
}

fn animate(layer: &CALayer, key: &str, from: f64, to: f64, seconds: f64, ease_in: bool) {
    let path = NSString::from_str(key);
    let animation = CABasicAnimation::animationWithKeyPath(Some(&path));
    let (start, end) = (NSNumber::new_f64(from), NSNumber::new_f64(to));
    let curve = unsafe { if ease_in { kCAMediaTimingFunctionEaseIn } else { kCAMediaTimingFunctionEaseOut } };
    unsafe {
        animation.setFromValue(Some(&start));
        animation.setToValue(Some(&end));
        layer.setValue_forKeyPath(Some(&end), &path);
    }
    animation.setDuration(seconds);
    animation.setTimingFunction(Some(&CAMediaTimingFunction::functionWithName(curve)));
    // Même clé : une animation en cours sur cette propriété est remplacée, pas empilée.
    layer.addAnimation_forKey(&animation, Some(&path));
}

impl Surface {
    pub fn build() -> Option<Self> {
        let mtm = MainThreadMarker::new()?;
        let screen = NSScreen::mainScreen(mtm)?;
        let visible = screen.visibleFrame();
        let size = (CARD_WIDTHS.1 + SHADOW_ROOM, CARD_HEIGHT + SHADOW_ROOM * 2.0);
        let right = visible.origin.x + visible.size.width;
        let origin = (right - size.0, visible.origin.y + visible.size.height - size.1 + SHADOW_ROOM - TOP_MARGIN);
        let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
            NSPanel::alloc(mtm),
            rect(origin.0, origin.1, size.0, size.1),
            NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel,
            NSBackingStoreType::Buffered,
            false,
        );
        unsafe { panel.setReleasedWhenClosed(false) };
        panel.setOpaque(false);
        panel.setBackgroundColor(Some(&NSColor::clearColor()));
        panel.setHasShadow(false);
        panel.setLevel(NSStatusWindowLevel);
        // Jamais de clic capté : la pastille ne doit rien bloquer de ce qu'elle recouvre.
        panel.setIgnoresMouseEvents(true);
        panel.setHidesOnDeactivate(false);
        panel.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::FullScreenAuxiliary
                | NSWindowCollectionBehavior::Stationary
                | NSWindowCollectionBehavior::IgnoresCycle,
        );

        let view = panel.contentView()?;
        view.setWantsLayer(true);
        let root = view.layer()?;
        let mut perspective = unsafe { CATransform3DIdentity };
        perspective.m34 = PERSPECTIVE;

        let scale = screen.backingScaleFactor();
        let card = CALayer::new();
        // Ancrée par son bord droit, collé à celui de l'écran : changer de largeur ne déplace que le bord gauche.
        card.setAnchorPoint(CGPoint::new(1.0, 0.5));
        card.setPosition(CGPoint::new(size.0, size.1 / 2.0));
        card.setBounds(rect(0.0, 0.0, CARD_WIDTHS.0, CARD_HEIGHT));
        card.setSublayerTransform(perspective);
        card.setBackgroundColor(Some(&color(CARD_COLOR)));
        card.setCornerRadius(CARD_RADIUS);
        card.setMaskedCorners(CACornerMask::LayerMinXMinYCorner | CACornerMask::LayerMinXMaxYCorner);
        card.setBorderWidth(1.0);
        card.setBorderColor(Some(&color(BORDER_COLOR)));
        card.setShadowOpacity(0.4);
        card.setShadowRadius(10.0);
        card.setShadowOffset(CGSize::new(0.0, -4.0));
        card.setOpacity(0.0);

        let cover = CALayer::new();
        cover.setFrame(rect(COVER_INSET, COVER_INSET, COVER, COVER));
        cover.setCornerRadius(COVER_RADIUS);
        cover.setMasksToBounds(true);
        cover.setBackgroundColor(Some(&color(COVER_COLOR)));
        cover.setContentsGravity(unsafe { kCAGravityResizeAspectFill });

        let title = text_layer(TITLE_BASE, TITLE_SIZE, true, TITLE_COLOR, scale);
        let artist = text_layer(ARTIST_BASE, ARTIST_SIZE, false, ARTIST_COLOR, scale);
        card.addSublayer(&cover);
        card.addSublayer(&title);
        card.addSublayer(&artist);
        root.addSublayer(&card);

        let corner = CGPoint::new(right, origin.1 + SHADOW_ROOM);
        let left = Arc::new(AtomicU64::new((right - CARD_WIDTHS.0).to_bits()));
        Some(Self { panel, card, cover, title, artist, corner, left })
    }

    /// Pose le contenu et ajuste la largeur de l'étiquette au plus long des deux textes.
    pub fn fill(&self, content: &ToastContent, animated: bool) {
        let resize_seconds = if animated { RESIZE_SECONDS } else { 0.0 };
        let image = content
            .image
            .as_deref()
            .and_then(|bytes| NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(bytes)));
        let title = NSString::from_str(&clean(&content.title));
        let artist = NSString::from_str(&clean(&content.artist));
        // Sans cela, Core Animation fond l'ancien contenu dans le nouveau : deux titres superposés un quart de seconde.
        CATransaction::begin();
        CATransaction::setDisableActions(true);
        unsafe {
            self.cover.setContents(image.as_deref().map(|image| -> &AnyObject { image }));
            self.title.setString(Some(&title));
            self.artist.setString(Some(&artist));
        }
        let text = self.title.preferredFrameSize().width.max(self.artist.preferredFrameSize().width).ceil();
        let width = (TEXT_LEFT + text + TEXT_RIGHT).clamp(CARD_WIDTHS.0, CARD_WIDTHS.1);
        for (layer, base) in [(&self.title, TITLE_BASE), (&self.artist, ARTIST_BASE)] {
            layer.setFrame(rect(TEXT_LEFT, base, width - TEXT_LEFT - TEXT_RIGHT, LINE_HEIGHT));
        }
        CATransaction::commit();

        CATransaction::begin();
        CATransaction::setDisableActions(resize_seconds == 0.0);
        CATransaction::setAnimationDuration(resize_seconds);
        CATransaction::setAnimationTimingFunction(Some(&CAMediaTimingFunction::functionWithName(unsafe { kCAMediaTimingFunctionEaseOut })));
        self.card.setBounds(rect(0.0, 0.0, width, CARD_HEIGHT));
        CATransaction::commit();
        self.left.store((self.corner.x - width).to_bits(), Ordering::SeqCst);
    }

    fn opacity(&self) -> f64 {
        let live = unsafe { self.card.presentationLayer() };
        f64::from(live.map_or_else(|| self.card.opacity(), |layer| layer.opacity()))
    }

    fn fade(&self, to: f32, seconds: f64) {
        animate(&self.card, KEY_OPACITY, self.opacity(), f64::from(to), seconds, false);
    }

    pub fn enter(&self) {
        self.panel.orderFrontRegardless();
        self.fade(1.0, ENTER_SECONDS);
        animate(&self.card, KEY_SLIDE, SLIDE, 0.0, ENTER_SECONDS, false);
    }

    pub fn leave(&self) {
        self.fade(0.0, LEAVE_SECONDS);
        animate(&self.card, KEY_SLIDE, 0.0, SLIDE, LEAVE_SECONDS, true);
    }

    /// Une fois sortie de l'écran, la fenêtre est retirée : elle ne coûte plus rien.
    pub fn park(&self) {
        self.panel.orderOut(None);
    }

    /// La pochette se met sur la tranche ; le nouveau contenu est posé à ce moment-là.
    pub fn flip_out(&self) {
        animate(&self.cover, KEY_FLIP, 0.0, FRAC_PI_2, FLIP_OUT_SECONDS, true);
    }

    pub fn flip_in(&self) {
        animate(&self.cover, KEY_FLIP, -FRAC_PI_2, 0.0, FLIP_IN_SECONDS, false);
        for layer in [&self.title, &self.artist] {
            animate(layer, KEY_OPACITY, 0.0, 1.0, TEXT_SWAP_SECONDS, false);
        }
    }

    pub fn dim(&self, hovered: bool) {
        self.fade(if hovered { HOVER_OPACITY } else { 1.0 }, HOVER_SECONDS);
    }

    /// Dit si le pointeur est sur l'étiquette ; utilisable depuis un autre fil.
    pub fn pointer_probe(&self) -> impl Fn() -> bool + Send + 'static {
        let (corner_x, corner_y, left) = (self.corner.x, self.corner.y, self.left.clone());
        move || {
            let pointer = NSEvent::mouseLocation();
            pointer.x >= f64::from_bits(left.load(Ordering::SeqCst))
                && pointer.x <= corner_x
                && pointer.y >= corner_y
                && pointer.y <= corner_y + CARD_HEIGHT
        }
    }
}
