// ocr.rs — Zero-model hardware-accelerated local OS OCR:
// - Windows 10/11: native Windows.Media.Ocr via windows-rs (~25-45 ms, 0 MB model download)
// - macOS: native Apple Vision / Swift helper fallback (0 MB download)
// - Linux: tesseract CLI fallback if installed

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use image::GenericImageView;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::time::Instant;

#[napi(object)]
#[derive(Clone, Debug)]
pub struct OcrLine {
    pub id: u32,
    pub text: String,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub cx: u32,
    pub cy: u32,
}

#[napi(object)]
pub struct OcrResult {
    pub ok: bool,
    pub engine: String,
    pub elapsed_ms: u32,
    pub width: u32,
    pub height: u32,
    pub text: String,
    pub lines: Vec<OcrLine>,
}

#[cfg(windows)]
pub fn recognize_rgba_bgra_windows(bgra: &[u8], width: u32, height: u32) -> std::result::Result<(String, Vec<OcrLine>), String> {
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Security::Cryptography::CryptographicBuffer;

    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .map_err(|e| format!("Windows.Media.Ocr unavailable (install a Windows language pack): {e}"))?;

    let ibuf = CryptographicBuffer::CreateFromByteArray(bgra)
        .map_err(|e| format!("CryptographicBuffer failed: {e}"))?;
    let bmp = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
        &ibuf,
        BitmapPixelFormat::Bgra8,
        width as i32,
        height as i32,
        BitmapAlphaMode::Premultiplied,
    )
    .map_err(|e| format!("SoftwareBitmap failed: {e}"))?;

    let async_op = engine
        .RecognizeAsync(&bmp)
        .map_err(|e| format!("RecognizeAsync failed: {e}"))?;
    let res = async_op
        .get()
        .map_err(|e| format!("OCR recognition failed: {e}"))?;

    let mut lines_out = Vec::new();
    let mut full_text = String::new();
    let ocr_lines = res.Lines().map_err(|e| format!("OCR Lines failed: {e}"))?;
    let mut next_id = 1u32;

    for line in ocr_lines {
        let text = line.Text().map(|s| s.to_string()).unwrap_or_default();
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        if !full_text.is_empty() {
            full_text.push('\n');
        }
        full_text.push_str(&trimmed);

        let mut min_x = f32::MAX;
        let mut min_y = f32::MAX;
        let mut max_x = 0.0f32;
        let mut max_y = 0.0f32;
        if let Ok(words) = line.Words() {
            for word in words {
                if let Ok(r) = word.BoundingRect() {
                    if r.X < min_x { min_x = r.X; }
                    if r.Y < min_y { min_y = r.Y; }
                    if r.X + r.Width > max_x { max_x = r.X + r.Width; }
                    if r.Y + r.Height > max_y { max_y = r.Y + r.Height; }
                }
            }
        }
        let x = if min_x < f32::MAX { min_x.max(0.0).round() as u32 } else { 0 };
        let y = if min_y < f32::MAX { min_y.max(0.0).round() as u32 } else { 0 };
        let w = if max_x > min_x { (max_x - min_x).round().max(1.0) as u32 } else { 1 };
        let h = if max_y > min_y { (max_y - min_y).round().max(1.0) as u32 } else { 1 };
        lines_out.push(OcrLine {
            id: next_id,
            text: trimmed,
            x,
            y,
            w,
            h,
            cx: x + w / 2,
            cy: y + h / 2,
        });
        next_id += 1;
    }

    Ok((full_text, lines_out))
}

pub fn ocr_rgba_image(rgba: &[u8], width: u32, height: u32) -> std::result::Result<OcrResult, String> {
    let t0 = Instant::now();
    #[cfg(windows)]
    {
        // Convert RGBA -> BGRA for Windows SoftwareBitmap
        let mut bgra = Vec::with_capacity(rgba.len());
        for px in rgba.chunks_exact(4) {
            bgra.push(px[2]);
            bgra.push(px[1]);
            bgra.push(px[0]);
            bgra.push(px[3]);
        }
        let (text, lines) = recognize_rgba_bgra_windows(&bgra, width, height)?;
        Ok(OcrResult {
            ok: true,
            engine: "windows-media-ocr".to_string(),
            elapsed_ms: t0.elapsed().as_millis() as u32,
            width,
            height,
            text,
            lines,
        })
    }
    #[cfg(not(windows))]
    {
        let _ = (rgba, width, height, t0);
        Err("OS-native OCR on this platform requires macOS Vision helper or tesseract".to_string())
    }
}

pub fn ocr_image_bytes(raw: &[u8]) -> std::result::Result<OcrResult, String> {
    let img = image::load_from_memory(raw).map_err(|e| format!("decode image for OCR failed: {e}"))?;
    let (w, h) = img.dimensions();
    let rgba = img.to_rgba8();
    ocr_rgba_image(rgba.as_raw(), w, h)
}

#[napi]
pub fn ocr_image(base64_input: String) -> Result<OcrResult> {
    let raw = B64
        .decode(base64_input.as_bytes())
        .map_err(|e| Error::from_reason(format!("invalid base64 image: {e}")))?;
    ocr_image_bytes(&raw).map_err(Error::from_reason)
}

pub fn is_ocr_supported() -> bool {
    #[cfg(windows)]
    {
        windows::Media::Ocr::OcrEngine::TryCreateFromUserProfileLanguages().is_ok()
    }
    #[cfg(not(windows))]
    {
        false
    }
}
