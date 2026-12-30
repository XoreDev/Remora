// lib.rs — Remora v2.0 Rust Native Addon (napi-rs)
// Exports SIMD vision/WebP/diff-crop, zero-model OS OCR, scoped OS fallback,
// pure-Rust PDF extraction, pure-Rust audio decoding, and 0-CPU download watcher.

#![deny(clippy::all)]

pub mod audio;
pub mod fswatch;
pub mod ocr;
pub mod os_fallback;
pub mod pdf;
pub mod vision;

use napi_derive::napi;

#[napi(object)]
pub struct NativeCapabilities {
    pub version: String,
    pub platform: String,
    pub vision: bool,
    pub ocr: bool,
    pub os_fallback: bool,
    pub pdf: bool,
    pub audio_decode: bool,
    pub fs_watch: bool,
}

#[napi]
pub fn capabilities() -> NativeCapabilities {
    NativeCapabilities {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        vision: true,
        ocr: ocr::is_ocr_supported(),
        os_fallback: os_fallback::is_os_fallback_supported(),
        pdf: true,
        audio_decode: true,
        fs_watch: true,
    }
}
