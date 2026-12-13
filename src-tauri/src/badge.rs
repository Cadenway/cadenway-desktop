//! The unread count on the application icon (`badge.set`).
//!
//! The web application sends the count of its inbox's rail badge (cadenway-webapp,
//! `InboxDesktopStore`); 0 clears it. The shell takes a whole number from 0 to [`MAX_COUNT`]
//! ([`parse_count`]) and shows it only while its `badge` setting is on; the count asked for last is
//! kept, so turning the setting back on shows it again, and showing the window again draws it
//! again where hiding the window dropped it.
//!
//! - **macOS**: the Dock tile's badge (`set_badge_count`).
//! - **Linux**: the Unity launcher count (`set_badge_count`), which docks that read the
//!   `com.canonical.Unity.LauncherEntry` signal show for the desktop entry Tauri names
//!   (`<productName>.desktop`); other desktops show nothing.
//! - **Windows**: the taskbar has no count, only an overlay icon on the window's button
//!   (`set_overlay_icon`). The shell draws it itself ([`overlay`]): a red disc with the count in
//!   white, `9+` from 10, as raw RGBA, so no image decoder or font is needed. Windows shows it
//!   only with large taskbar buttons and badges allowed in the taskbar's settings.

use std::sync::atomic::{AtomicU32, Ordering};

use serde_json::Value;
use tauri::{AppHandle, Manager, Runtime};

/// The largest count the shell shows; the web application's inbox never comes near it.
pub const MAX_COUNT: u32 = 99_999;

/// Reads a count: a whole number from 0 to [`MAX_COUNT`]. Anything else, a fraction, a negative
/// number, a string, is refused.
pub fn parse_count(value: &Value) -> Option<u32> {
    let count = value.as_u64()?;
    u32::try_from(count).ok().filter(|count| *count <= MAX_COUNT)
}

/// The count asked for last, shown or not.
#[derive(Default)]
pub struct Badge {
    requested: AtomicU32,
}

impl Badge {
    /// Keeps a count and shows it when the setting is on; 0 or a setting off clears the icon.
    pub fn set<R: Runtime>(&self, app: &AppHandle<R>, count: u32, enabled: bool) -> bool {
        self.requested.store(count, Ordering::Relaxed);
        draw(app, if enabled { count } else { 0 })
    }

    /// Draws the kept count again, or clears it: after the setting changed, or once the window
    /// shows again.
    pub fn refresh<R: Runtime>(&self, app: &AppHandle<R>, enabled: bool) {
        let count = if enabled { self.requested.load(Ordering::Relaxed) } else { 0 };
        draw(app, count);
    }
}

/// Puts a count on the application icon of the main window; 0 clears it.
fn draw<R: Runtime>(app: &AppHandle<R>, count: u32) -> bool {
    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) else { return false };
    #[cfg(windows)]
    let drawn = window.set_overlay_icon(overlay::image(count));
    #[cfg(not(windows))]
    let drawn = window.set_badge_count((count > 0).then_some(i64::from(count)));
    drawn.is_ok()
}

/// The taskbar overlay of Windows: a 32 x 32 RGBA image Windows scales to its overlay size.
#[cfg(any(windows, test))]
pub mod overlay {
    use tauri::image::Image;

    /// The side of the image, in pixels.
    pub const SIZE: u16 = 32;

    /// The disc's color, opaque red.
    const DISC: [u8; 3] = [220, 38, 38];

    /// The count's color, white.
    const TEXT: [u8; 3] = [255, 255, 255];

    /// Digits 0 to 9 and `+`, 5 pixels wide and 7 high, one row per byte, leftmost pixel in bit 4.
    const GLYPHS: [[u8; 7]; 11] = [
        [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
        [0b11111, 0b00010, 0b00100, 0b00010, 0b00001, 0b10001, 0b01110],
        [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
        [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
    ];

    /// The glyph of `+` in [`GLYPHS`].
    const PLUS: usize = 10;

    /// The overlay of a count, or `None` for 0, which removes it.
    pub fn image(count: u32) -> Option<Image<'static>> {
        let side = u32::from(SIZE);
        rgba(count).map(|pixels| Image::new_owned(pixels, side, side))
    }

    /// The pixels of the overlay, row by row, 4 bytes each; `None` for 0.
    pub fn rgba(count: u32) -> Option<Vec<u8>> {
        let glyphs: &[usize] = match count {
            0 => return None,
            1 => &[1],
            2 => &[2],
            3 => &[3],
            4 => &[4],
            5 => &[5],
            6 => &[6],
            7 => &[7],
            8 => &[8],
            9 => &[9],
            _ => &[9, PLUS],
        };
        // One digit large; `9+` smaller, so both glyphs fit inside the disc. A glyph is 5 pixels
        // wide and the next one starts after a 1-pixel gap, both times the scale.
        let (scale, width): (u16, u16) = if glyphs.len() == 1 { (3, 15) } else { (2, 22) };
        let (left, top) = ((SIZE - width) / 2, (SIZE - 7 * scale) / 2);
        let side = usize::from(SIZE);
        let mut pixels = Vec::with_capacity(side * side * 4);
        for y in 0..SIZE {
            for x in 0..SIZE {
                let coverage = disc_coverage(x, y);
                let lit = coverage > 0.0 && is_text(glyphs, scale, (x, y), (left, top));
                let [red, green, blue] = if lit { TEXT } else { DISC };
                pixels.extend_from_slice(&[red, green, blue, alpha(coverage)]);
            }
        }
        Some(pixels)
    }

    /// How much of a pixel the disc covers, from 0 to 1, for a smooth edge.
    fn disc_coverage(x: u16, y: u16) -> f32 {
        let center = f32::from(SIZE) / 2.0;
        let (dx, dy) = (f32::from(x) + 0.5 - center, f32::from(y) + 0.5 - center);
        (center + 0.5 - (dx * dx + dy * dy).sqrt()).clamp(0.0, 1.0)
    }

    /// An opacity from 0 to 255: the first level at or above the coverage, by steps of 1/255.
    fn alpha(coverage: f32) -> u8 {
        (0..=u8::MAX).find(|level| f32::from(*level) >= coverage * 255.0 - 0.5).unwrap_or(u8::MAX)
    }

    /// Tells whether a pixel belongs to the count's glyphs, drawn from `origin`.
    fn is_text(glyphs: &[usize], scale: u16, (x, y): (u16, u16), origin: (u16, u16)) -> bool {
        let (Some(dx), Some(dy)) = (x.checked_sub(origin.0), y.checked_sub(origin.1)) else {
            return false;
        };
        let (column, row) = (dx / scale, dy / scale);
        let (index, column, row) = (usize::from(column / 6), column % 6, usize::from(row));
        let Some(bits) = glyphs.get(index).and_then(|glyph| GLYPHS.get(*glyph)?.get(row)) else {
            return false;
        };
        column < 5 && bits & (0b10000 >> column) != 0
    }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::json;

    use super::*;

    /// The shared cases of `bridge/contract/desktop-arguments.json`, which `pnpm test:contract`
    /// also runs against the web application's `isBadgeCount`.
    #[derive(Deserialize)]
    struct Cases {
        badges: Vec<BadgeCase>,
    }

    #[derive(Deserialize)]
    struct BadgeCase {
        count: Value,
        shell: bool,
    }

    #[test]
    fn takes_whole_counts_up_to_the_bound_only() {
        let cases: Cases =
            serde_json::from_str(include_str!("../../bridge/contract/desktop-arguments.json"))
                .unwrap();
        assert!(cases.badges.len() >= 10);
        for case in cases.badges {
            assert_eq!(parse_count(&case.count).is_some(), case.shell, "{}", case.count);
        }
        assert_eq!(parse_count(&json!(0)), Some(0));
        assert_eq!(parse_count(&json!(MAX_COUNT)), Some(MAX_COUNT));
    }

    fn pixel(pixels: &[u8], x: usize, y: usize) -> [u8; 4] {
        let start = (y * usize::from(overlay::SIZE) + x) * 4;
        pixels[start..start + 4].try_into().unwrap()
    }

    #[test]
    fn draws_no_overlay_for_zero() {
        assert_eq!(overlay::rgba(0), None);
        assert!(overlay::image(0).is_none());
    }

    #[test]
    fn draws_a_red_disc_with_a_white_count() {
        let pixels = overlay::rgba(1).unwrap();
        assert_eq!(pixels.len(), usize::from(overlay::SIZE).pow(2) * 4);
        assert_eq!(pixel(&pixels, 0, 0)[3], 0, "the corners stay transparent");
        assert_eq!(pixel(&pixels, 31, 31)[3], 0);
        assert_eq!(pixel(&pixels, 16, 3), [220, 38, 38, 255], "the disc is opaque red");
        // The stem of the `1`, drawn three times larger from the glyph's middle column.
        assert_eq!(pixel(&pixels, 16, 16), [255, 255, 255, 255]);
        let image = overlay::image(1).unwrap();
        let side = u32::from(overlay::SIZE);
        assert_eq!((image.width(), image.height()), (side, side));
    }

    #[test]
    fn draws_each_digit_and_nine_plus_from_ten() {
        let drawn: Vec<Vec<u8>> = (1..=10).map(|count| overlay::rgba(count).unwrap()).collect();
        for (index, pixels) in drawn.iter().enumerate() {
            assert!(!drawn[index + 1..].contains(pixels), "count {} repeats", index + 1);
        }
        assert_eq!(overlay::rgba(10), overlay::rgba(MAX_COUNT));
        assert_eq!(overlay::rgba(10), overlay::rgba(u32::MAX));
    }
}
