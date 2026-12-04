//! Windows : l'étiquette est une fenêtre « en couches » dessinée pixel par pixel, que les clics traversent.
//! GDI n'écrit pas la transparence : le texte est donc rendu à part en blanc sur noir, et sert de masque.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Instant;

use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Gdi::{
    AC_SRC_ALPHA, AC_SRC_OVER, ANTIALIASED_QUALITY, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION, CLIP_DEFAULT_PRECIS,
    CreateCompatibleDC, CreateDIBSection, CreateFontW, DEFAULT_CHARSET, DIB_RGB_COLORS, DT_END_ELLIPSIS, DT_NOPREFIX, DT_SINGLELINE,
    DT_VCENTER, DeleteDC, DeleteObject, DrawTextW, GdiFlush, GetTextExtentPoint32W, HBITMAP, HDC, HFONT, HGDIOBJ, OUT_DEFAULT_PRECIS,
    SelectObject, SetBkMode, SetTextColor, TRANSPARENT,
};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_WICPixelFormat32bppPBGRA, IWICImagingFactory, WICBitmapDitherTypeNone,
    WICBitmapInterpolationModeFant, WICBitmapPaletteTypeCustom, WICDecodeMetadataCacheOnDemand, WICRect,
};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForSystem;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GWLP_USERDATA, GetCursorPos, GetWindowLongPtrW, KillTimer, RegisterClassExW,
    SPI_GETWORKAREA, SW_HIDE, SW_SHOWNOACTIVATE, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, SetTimer, SetWindowLongPtrW, ShowWindow,
    SystemParametersInfoW, ULW_ALPHA, UpdateLayeredWindow, WM_TIMER, WNDCLASSEXW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};
use windows::core::{PCWSTR, w};

use super::{
    ARTIST_COLOR, ARTIST_SIZE, BORDER_COLOR, CARD_COLOR, CARD_HEIGHT, CARD_RADIUS, CARD_WIDTHS, COVER, COVER_COLOR, COVER_INSET,
    COVER_RADIUS, ENTER_SECONDS, FLIP_IN_SECONDS, FLIP_OUT_SECONDS, HOVER_OPACITY, HOVER_SECONDS, LEAVE_SECONDS, LINE_HEIGHT,
    RESIZE_SECONDS, SHADOW_ROOM, TEXT_LEFT, TEXT_RIGHT, TEXT_SWAP_SECONDS, TITLE_COLOR, TITLE_SIZE, TOP_MARGIN, ToastContent, clean,
};

/// Assez pour sortir entièrement de la fenêtre par la droite.
const SLIDE: f64 = CARD_WIDTHS.1 + SHADOW_ROOM;
const TITLE_TOP: f64 = 14.0;
const ARTIST_TOP: f64 = 32.0;
const TITLE_WEIGHT: i32 = 600;
const ARTIST_WEIGHT: i32 = 400;
const SHADOW_ALPHA: f64 = 0.34;
const SHADOW_DROP: f64 = 4.0;
const BASE_DPI: f64 = 96.0;
const FRAME_TIMER: usize = 1;
const FRAME_MS: u32 = 15;

type Rgb = (f64, f64, f64);

#[derive(Clone, Copy)]
enum Ease {
    In,
    Out,
}

#[derive(Clone, Copy)]
struct Tween {
    from: f64,
    to: f64,
    start: Instant,
    seconds: f64,
    ease: Ease,
}

impl Tween {
    fn still(value: f64) -> Self {
        Self { from: value, to: value, start: Instant::now(), seconds: 0.0, ease: Ease::Out }
    }

    fn done(&self, now: Instant) -> bool {
        now.duration_since(self.start).as_secs_f64() >= self.seconds
    }

    fn at(&self, now: Instant) -> f64 {
        if self.done(now) {
            return self.to;
        }
        let progress = now.duration_since(self.start).as_secs_f64() / self.seconds;
        let eased = match self.ease {
            Ease::In => progress.powi(3),
            Ease::Out => 1.0 - (1.0 - progress).powi(3),
        };
        self.from + (self.to - self.from) * eased
    }

    fn run(&mut self, from: f64, to: f64, seconds: f64, ease: Ease) {
        *self = Self { from, to, start: Instant::now(), seconds, ease };
    }

    /// Repart de la valeur du moment : une animation interrompue ne saute pas.
    fn go(&mut self, to: f64, seconds: f64, ease: Ease) {
        let from = self.at(Instant::now());
        self.run(from, to, seconds, ease);
    }
}

struct Canvas {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    pixels: *mut u32,
    width: i32,
    height: i32,
}

impl Canvas {
    fn new(width: i32, height: i32) -> Option<Self> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                // Négatif : la première ligne du tampon est celle du haut.
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        unsafe {
            let dc = CreateCompatibleDC(None);
            if dc.is_invalid() {
                return None;
            }
            let mut bits = std::ptr::null_mut();
            let Ok(bitmap) = CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) else {
                let _ = DeleteDC(dc);
                return None;
            };
            let previous = SelectObject(dc, bitmap.into());
            Some(Self { dc, bitmap, previous, pixels: bits.cast(), width, height })
        }
    }

    fn pixels(&mut self) -> &mut [u32] {
        unsafe { std::slice::from_raw_parts_mut(self.pixels, (self.width * self.height) as usize) }
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.dc);
        }
    }
}

#[derive(Default)]
struct Mask {
    coverage: Vec<u8>,
    width: usize,
    height: usize,
    /// Largeur réelle du texte, en pixels, avant coupe.
    ink: f64,
}

fn text_mask(scratch: &mut Canvas, font: HFONT, text: &str) -> Mask {
    scratch.pixels().fill(0);
    let mut units: Vec<u16> = text.encode_utf16().collect();
    let mut extent = SIZE::default();
    unsafe {
        let previous = SelectObject(scratch.dc, font.into());
        SetBkMode(scratch.dc, TRANSPARENT);
        SetTextColor(scratch.dc, COLORREF(0x00FF_FFFF));
        if !units.is_empty() {
            let _ = GetTextExtentPoint32W(scratch.dc, &units, &mut extent);
            let mut area = RECT { left: 0, top: 0, right: scratch.width, bottom: scratch.height };
            DrawTextW(scratch.dc, &mut units, &mut area, DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX);
        }
        SelectObject(scratch.dc, previous);
        let _ = GdiFlush();
    }
    let (width, height) = (scratch.width as usize, scratch.height as usize);
    let coverage = scratch.pixels().iter().map(|pixel| (pixel & 0xFF) as u8).collect();
    Mask { coverage, width, height, ink: f64::from(extent.cx) }
}

fn font(pixels: f64, weight: i32) -> HFONT {
    unsafe {
        CreateFontW(
            -(pixels.round() as i32),
            0,
            0,
            0,
            weight,
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            ANTIALIASED_QUALITY,
            0,
            w!("Segoe UI"),
        )
    }
}

/// Décode la pochette et la ramène à un carré de `side` pixels, recadré au centre.
fn decode_cover(bytes: &[u8], side: u32) -> Option<Vec<u32>> {
    unsafe {
        let factory: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER).ok()?;
        let stream = factory.CreateStream().ok()?;
        stream.InitializeFromMemory(bytes).ok()?;
        let decoder = factory.CreateDecoderFromStream(&stream, std::ptr::null(), WICDecodeMetadataCacheOnDemand).ok()?;
        let frame = decoder.GetFrame(0).ok()?;
        let (mut width, mut height) = (0u32, 0u32);
        frame.GetSize(&mut width, &mut height).ok()?;
        if width == 0 || height == 0 {
            return None;
        }
        let ratio = f64::from(side) / f64::from(width.min(height));
        let scaled_width = ((f64::from(width) * ratio).round() as u32).max(side);
        let scaled_height = ((f64::from(height) * ratio).round() as u32).max(side);
        let scaler = factory.CreateBitmapScaler().ok()?;
        scaler.Initialize(&frame, scaled_width, scaled_height, WICBitmapInterpolationModeFant).ok()?;
        let converter = factory.CreateFormatConverter().ok()?;
        converter
            .Initialize(&scaler, &GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone, None, 0.0, WICBitmapPaletteTypeCustom)
            .ok()?;
        let crop = WICRect {
            X: ((scaled_width - side) / 2) as i32,
            Y: ((scaled_height - side) / 2) as i32,
            Width: side as i32,
            Height: side as i32,
        };
        let mut raw = vec![0u8; (side * side * 4) as usize];
        converter.CopyPixels(&crop, side * 4, &mut raw).ok()?;
        Some(raw.chunks_exact(4).map(|bgra| u32::from_le_bytes([bgra[0], bgra[1], bgra[2], bgra[3]])).collect())
    }
}

fn over(pixel: &mut [f64; 4], color: Rgb, alpha: f64) {
    let keep = 1.0 - alpha;
    pixel[0] = color.0 * alpha + pixel[0] * keep;
    pixel[1] = color.1 * alpha + pixel[1] * keep;
    pixel[2] = color.2 * alpha + pixel[2] * keep;
    pixel[3] = alpha + pixel[3] * keep;
}

/// Distance signée au bord d'un rectangle arrondi (négative à l'intérieur).
fn rounded_distance(x: f64, y: f64, center: (f64, f64), half: (f64, f64), radius: f64) -> f64 {
    let dx = (x - center.0).abs() - (half.0 - radius);
    let dy = (y - center.1).abs() - (half.1 - radius);
    dx.max(0.0).hypot(dy.max(0.0)) + dx.max(dy).min(0.0) - radius
}

fn edge(distance: f64) -> f64 {
    (0.5 - distance).clamp(0.0, 1.0)
}

struct State {
    window: HWND,
    scale: f64,
    origin: POINT,
    frame: Canvas,
    scratch: Canvas,
    title_font: HFONT,
    artist_font: HFONT,
    title: Mask,
    artist: Mask,
    cover: Option<Vec<u32>>,
    cover_side: usize,
    width: Tween,
    slide: Tween,
    opacity: Tween,
    flip: Tween,
    text: Tween,
    ticking: bool,
    /// Bord gauche de la carte à l'écran : il bouge avec la largeur, et le fil du survol le lit.
    left: Arc<AtomicI32>,
}

impl State {
    fn settled(&self, now: Instant) -> bool {
        [&self.width, &self.slide, &self.opacity, &self.flip, &self.text].iter().all(|tween| tween.done(now))
    }

    fn animate(&mut self) {
        if !self.ticking {
            self.ticking = unsafe { SetTimer(Some(self.window), FRAME_TIMER, FRAME_MS, None) } != 0;
        }
        self.present();
    }

    fn stop(&mut self) {
        if self.ticking {
            let _ = unsafe { KillTimer(Some(self.window), FRAME_TIMER) };
            self.ticking = false;
        }
    }

    fn tick(&mut self) {
        self.present();
        if self.settled(Instant::now()) {
            self.stop();
        }
    }

    fn present(&mut self) {
        let now = Instant::now();
        self.draw(now);
        let size = SIZE { cx: self.frame.width, cy: self.frame.height };
        let source = POINT::default();
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: (self.opacity.at(now).clamp(0.0, 1.0) * 255.0).round() as u8,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        let _ = unsafe {
            UpdateLayeredWindow(
                self.window,
                None,
                Some(&self.origin),
                Some(&size),
                Some(self.frame.dc),
                Some(&source),
                COLORREF(0),
                Some(&blend),
                ULW_ALPHA,
            )
        };
    }

    fn draw(&mut self, now: Instant) {
        let scale = self.scale;
        let (width, height) = (self.frame.width as usize, self.frame.height as usize);
        let card_left = width as f64 - self.width.at(now) * scale + self.slide.at(now) * scale;
        let card_top = SHADOW_ROOM * scale;
        let card_height = CARD_HEIGHT * scale;
        // La carte touche le bord droit de l'écran : seuls ses coins gauches sont arrondis, d'où ce rectangle qui déborde.
        let far_right = card_left + 4.0 * width as f64;
        let card_center = ((card_left + far_right) / 2.0, card_top + card_height / 2.0);
        let card_half = ((far_right - card_left) / 2.0, card_height / 2.0);
        let radius = CARD_RADIUS * scale;
        let border = scale.round().max(1.0);
        let shadow_reach = SHADOW_ROOM * scale;
        let shadow_drop = SHADOW_DROP * scale;

        let side = self.cover_side as f64;
        let flip = self.flip.at(now).clamp(0.0, 1.0);
        let cover_center = (card_left + COVER_INSET * scale + side / 2.0, card_top + card_height / 2.0);
        let cover_radius = COVER_RADIUS * scale;

        let text_alpha = self.text.at(now).clamp(0.0, 1.0);
        let text_left = (card_left + TEXT_LEFT * scale).round() as i64;
        let lines = [
            (&self.title, (card_top + TITLE_TOP * scale).round() as i64, (TITLE_COLOR.0, TITLE_COLOR.1, TITLE_COLOR.2)),
            (&self.artist, (card_top + ARTIST_TOP * scale).round() as i64, (ARTIST_COLOR.0, ARTIST_COLOR.1, ARTIST_COLOR.2)),
        ];
        let cover = self.cover.as_deref();
        let cover_side = self.cover_side;
        let pixels = unsafe { std::slice::from_raw_parts_mut(self.frame.pixels, width * height) };

        for row in 0..height {
            let y = row as f64 + 0.5;
            for column in 0..width {
                let x = column as f64 + 0.5;
                let mut pixel = [0.0f64; 4];

                let shadow = rounded_distance(x, y - shadow_drop, card_center, card_half, radius);
                if shadow > -1.0 && shadow < shadow_reach {
                    let fall = 1.0 - (shadow.max(0.0) / shadow_reach);
                    over(&mut pixel, (0.0, 0.0, 0.0), SHADOW_ALPHA * fall * fall);
                }

                let distance = rounded_distance(x, y, card_center, card_half, radius);
                let inside = edge(distance);
                if inside > 0.0 {
                    over(&mut pixel, (CARD_COLOR.0, CARD_COLOR.1, CARD_COLOR.2), inside * CARD_COLOR.3);
                    let rim = inside - edge(distance + border);
                    if rim > 0.0 {
                        over(&mut pixel, (BORDER_COLOR.0, BORDER_COLOR.1, BORDER_COLOR.2), rim * BORDER_COLOR.3);
                    }

                    // La pochette qui se retourne est simplement écrasée en largeur autour de son axe.
                    if flip > 0.01 {
                        let u = (x - cover_center.0) / flip + side / 2.0;
                        let v = y - cover_center.1 + side / 2.0;
                        if u >= 0.0 && u < side && v >= 0.0 && v < side {
                            let rounded = edge(rounded_distance(u, v, (side / 2.0, side / 2.0), (side / 2.0, side / 2.0), cover_radius));
                            let color = cover.map_or((COVER_COLOR.0, COVER_COLOR.1, COVER_COLOR.2), |image| {
                                let texel = image[(v as usize).min(cover_side - 1) * cover_side + (u as usize).min(cover_side - 1)];
                                (
                                    f64::from((texel >> 16) & 0xFF) / 255.0,
                                    f64::from((texel >> 8) & 0xFF) / 255.0,
                                    f64::from(texel & 0xFF) / 255.0,
                                )
                            });
                            over(&mut pixel, color, rounded);
                        }
                    }

                    for (mask, top, color) in &lines {
                        let (mx, my) = (column as i64 - text_left, row as i64 - top);
                        if mx >= 0 && my >= 0 && (mx as usize) < mask.width && (my as usize) < mask.height {
                            let ink = mask.coverage[my as usize * mask.width + mx as usize];
                            if ink > 0 {
                                over(&mut pixel, *color, f64::from(ink) / 255.0 * text_alpha * inside);
                            }
                        }
                    }
                }

                let channel = |value: f64| (value.clamp(0.0, 1.0) * 255.0).round() as u32;
                pixels[row * width + column] =
                    channel(pixel[3]) << 24 | channel(pixel[0]) << 16 | channel(pixel[1]) << 8 | channel(pixel[2]);
            }
        }
    }
}

unsafe extern "system" fn window_proc(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if message == WM_TIMER && wparam.0 == FRAME_TIMER {
        let state = unsafe { GetWindowLongPtrW(window, GWLP_USERDATA) } as *const RefCell<State>;
        if let Some(state) = unsafe { state.as_ref() }
            && let Ok(mut state) = state.try_borrow_mut()
        {
            state.tick();
        }
        return LRESULT(0);
    }
    unsafe { DefWindowProcW(window, message, wparam, lparam) }
}

pub struct Surface {
    state: Rc<RefCell<State>>,
}

impl Surface {
    pub fn build() -> Option<Self> {
        let class = w!("SpotiRustToast");
        unsafe {
            let instance = GetModuleHandleW(None).ok()?;
            let definition = WNDCLASSEXW {
                cbSize: size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(window_proc),
                hInstance: instance.into(),
                lpszClassName: class,
                ..Default::default()
            };
            // Un second appel échoue parce que la classe existe déjà : sans conséquence.
            RegisterClassExW(&definition);

            let scale = f64::from(GetDpiForSystem()) / BASE_DPI;
            let width = (SLIDE * scale).round() as i32;
            let height = ((CARD_HEIGHT + 2.0 * SHADOW_ROOM) * scale).round() as i32;
            let mut work = RECT::default();
            SystemParametersInfoW(SPI_GETWORKAREA, 0, Some((&raw mut work).cast()), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)).ok()?;
            let origin = POINT { x: work.right - width, y: work.top + ((TOP_MARGIN - SHADOW_ROOM) * scale).round() as i32 };

            let frame = Canvas::new(width, height)?;
            let text_width = ((CARD_WIDTHS.1 - TEXT_LEFT - TEXT_RIGHT) * scale).round() as i32;
            let scratch = Canvas::new(text_width, (LINE_HEIGHT * scale).round() as i32)?;

            // Les clics traversent la fenêtre, elle ne prend jamais le focus et n'apparaît pas dans la barre des tâches.
            let window = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                class,
                PCWSTR::null(),
                WS_POPUP,
                origin.x,
                origin.y,
                width,
                height,
                None,
                None,
                Some(instance.into()),
                None,
            )
            .ok()?;

            let state = Rc::new(RefCell::new(State {
                window,
                scale,
                origin,
                frame,
                scratch,
                title_font: font(TITLE_SIZE * scale, TITLE_WEIGHT),
                artist_font: font(ARTIST_SIZE * scale, ARTIST_WEIGHT),
                title: Mask::default(),
                artist: Mask::default(),
                cover: None,
                cover_side: (COVER * scale).round() as usize,
                width: Tween::still(CARD_WIDTHS.0),
                slide: Tween::still(SLIDE),
                opacity: Tween::still(0.0),
                flip: Tween::still(1.0),
                text: Tween::still(1.0),
                ticking: false,
                left: Arc::new(AtomicI32::new(origin.x + width)),
            }));
            SetWindowLongPtrW(window, GWLP_USERDATA, Rc::as_ptr(&state) as isize);
            Some(Self { state })
        }
    }

    pub fn fill(&self, content: &ToastContent, animated: bool) {
        let mut state = self.state.borrow_mut();
        let state = &mut *state;
        state.title = text_mask(&mut state.scratch, state.title_font, &clean(&content.title));
        state.artist = text_mask(&mut state.scratch, state.artist_font, &clean(&content.artist));
        state.cover = content.image.as_deref().and_then(|bytes| decode_cover(bytes, state.cover_side as u32));

        let text = state.title.ink.max(state.artist.ink) / state.scale;
        let width = (TEXT_LEFT + text + TEXT_RIGHT).ceil().clamp(CARD_WIDTHS.0, CARD_WIDTHS.1);
        if animated {
            state.width.go(width, RESIZE_SECONDS, Ease::Out);
        } else {
            state.width = Tween::still(width);
        }
        let left = state.origin.x + state.frame.width - (width * state.scale).round() as i32;
        state.left.store(left, Ordering::SeqCst);
        state.animate();
    }

    pub fn enter(&self) {
        let mut state = self.state.borrow_mut();
        let _ = unsafe { ShowWindow(state.window, SW_SHOWNOACTIVATE) };
        state.opacity.go(1.0, ENTER_SECONDS, Ease::Out);
        state.slide.run(SLIDE, 0.0, ENTER_SECONDS, Ease::Out);
        state.animate();
    }

    pub fn leave(&self) {
        let mut state = self.state.borrow_mut();
        state.opacity.go(0.0, LEAVE_SECONDS, Ease::In);
        state.slide.run(0.0, SLIDE, LEAVE_SECONDS, Ease::In);
        state.animate();
    }

    /// Une fois sortie de l'écran, la fenêtre est cachée et son minuteur arrêté : elle ne coûte plus rien.
    pub fn park(&self) {
        let mut state = self.state.borrow_mut();
        state.stop();
        let _ = unsafe { ShowWindow(state.window, SW_HIDE) };
    }

    /// La pochette se met sur la tranche ; le nouveau contenu est posé à ce moment-là.
    pub fn flip_out(&self) {
        let mut state = self.state.borrow_mut();
        state.flip.run(1.0, 0.0, FLIP_OUT_SECONDS, Ease::In);
        state.animate();
    }

    pub fn flip_in(&self) {
        let mut state = self.state.borrow_mut();
        state.flip.run(0.0, 1.0, FLIP_IN_SECONDS, Ease::Out);
        state.text.run(0.0, 1.0, TEXT_SWAP_SECONDS, Ease::Out);
        state.animate();
    }

    pub fn dim(&self, hovered: bool) {
        let mut state = self.state.borrow_mut();
        state.opacity.go(if hovered { f64::from(HOVER_OPACITY) } else { 1.0 }, HOVER_SECONDS, Ease::Out);
        state.animate();
    }

    /// Dit si le pointeur est sur l'étiquette ; utilisable depuis un autre fil.
    pub fn pointer_probe(&self) -> impl Fn() -> bool + Send + 'static {
        let state = self.state.borrow();
        let left = state.left.clone();
        let right = state.origin.x + state.frame.width;
        let top = state.origin.y + (SHADOW_ROOM * state.scale).round() as i32;
        let bottom = top + (CARD_HEIGHT * state.scale).round() as i32;
        move || {
            let mut pointer = POINT::default();
            unsafe { GetCursorPos(&mut pointer) }.is_ok()
                && pointer.x >= left.load(Ordering::SeqCst)
                && pointer.x <= right
                && pointer.y >= top
                && pointer.y <= bottom
        }
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        let mut state = self.state.borrow_mut();
        state.stop();
        unsafe {
            SetWindowLongPtrW(state.window, GWLP_USERDATA, 0);
            let _ = DestroyWindow(state.window);
            let _ = DeleteObject(state.title_font.into());
            let _ = DeleteObject(state.artist_font.into());
        }
    }
}
