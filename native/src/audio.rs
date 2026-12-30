// audio.rs — Zero-ffmpeg pure-Rust audio decoder & 16kHz mono 16-bit PCM WAV normalizer
// powered by symphonia + rubato. Decodes WAV, MP3, OGG/Vorbis, AAC/M4A, WebM/MKV directly in memory.

use napi::bindgen_prelude::*;
use napi_derive::napi;
use rubato::{FftFixedIn, Resampler};
use std::io::Cursor;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

const TARGET_SR: u32 = 16_000;

#[napi(object)]
pub struct DecodedAudio {
    pub ok: bool,
    pub engine: String,
    pub sample_rate: u32,
    pub duration_sec: f64,
    pub peak_db: f64,
    pub rms_db: f64,
    pub wav_bytes: Buffer,
}

fn resample_mono(samples: &[f32], from_sr: u32, to_sr: u32) -> std::result::Result<Vec<f32>, String> {
    if from_sr == to_sr || samples.is_empty() {
        return Ok(samples.to_vec());
    }
    let chunk_size = 1024usize;
    let mut resampler = FftFixedIn::<f32>::new(from_sr as usize, to_sr as usize, chunk_size, 2, 1)
        .map_err(|e| format!("resampler init failed: {e}"))?;
    let mut out = Vec::with_capacity((samples.len() as f64 * (to_sr as f64 / from_sr as f64)) as usize + chunk_size);
    let mut pos = 0usize;
    while pos < samples.len() {
        let end = (pos + chunk_size).min(samples.len());
        let mut block = samples[pos..end].to_vec();
        if block.len() < chunk_size {
            block.resize(chunk_size, 0.0);
        }
        let res = resampler
            .process(&[block], None)
            .map_err(|e| format!("resample process failed: {e}"))?;
        if let Some(ch) = res.first() {
            out.extend_from_slice(ch);
        }
        pos += chunk_size;
    }
    let expected = ((samples.len() as f64) * (to_sr as f64 / from_sr as f64)).round() as usize;
    out.truncate(expected);
    Ok(out)
}

fn encode_wav_pcm16(samples: &[f32], sr: u32) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&sr.to_le_bytes());
    wav.extend_from_slice(&(sr * 2).to_le_bytes()); // byte rate
    wav.extend_from_slice(&2u16.to_le_bytes()); // block align
    wav.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples {
        let clamped = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        wav.extend_from_slice(&clamped.to_le_bytes());
    }
    wav
}

pub fn decode_audio_bytes(bytes: &[u8], ext_hint: Option<&str>) -> std::result::Result<(Vec<u8>, f64, f64, f64), String> {
    let cursor = Cursor::new(bytes.to_vec());
    let mss = MediaSourceStream::new(Box::new(cursor), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = ext_hint {
        let clean = ext.trim_start_matches('.');
        if !clean.is_empty() {
            hint.with_extension(clean);
        }
    }
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("symphonia probe failed: {e}"))?;
    let mut format = probed.format;
    let track = format
        .default_track()
        .ok_or_else(|| "No audio track found in input".to_string())?;
    let track_id = track.id;
    let src_sr = track.codec_params.sample_rate.unwrap_or(44_100);
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("symphonia codec unsupported: {e}"))?;

    let mut mono = Vec::<f32>::new();
    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymError::IoError(_)) => break,
            Err(SymError::ResetRequired) => continue,
            Err(e) => return Err(format!("packet read failed: {e}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymError::DecodeError(_)) => continue,
            Err(e) => return Err(format!("decode error: {e}")),
        };
        let spec = *decoded.spec();
        let channels = spec.channels.count().max(1);
        let mut sbuf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        sbuf.copy_interleaved_ref(decoded);
        let interleaved = sbuf.samples();
        for frame in interleaved.chunks_exact(channels) {
            let avg = frame.iter().copied().sum::<f32>() / (channels as f32);
            mono.push(avg);
        }
    }

    if mono.is_empty() {
        return Err("Decoded 0 audio samples".to_string());
    }
    let resampled = resample_mono(&mono, src_sr, TARGET_SR)?;
    let mut peak = 0.0f32;
    let mut sum_sq = 0.0f64;
    for &s in &resampled {
        let a = s.abs();
        if a > peak { peak = a; }
        sum_sq += (s as f64) * (s as f64);
    }
    let rms = (sum_sq / (resampled.len().max(1) as f64)).sqrt();
    let duration_sec = ((resampled.len() as f64 / TARGET_SR as f64) * 100.0).round() / 100.0;
    let peak_db = if peak > 1e-6 { ((20.0 * (peak as f64).log10()) * 10.0).round() / 10.0 } else { -100.0 };
    let rms_db = if rms > 1e-6 { ((20.0 * rms.log10()) * 10.0).round() / 10.0 } else { -100.0 };
    let wav = encode_wav_pcm16(&resampled, TARGET_SR);
    Ok((wav, duration_sec, peak_db, rms_db))
}

#[napi]
pub fn decode_audio_to_wav16k(audio_bytes: Buffer, ext_hint: Option<String>) -> Result<DecodedAudio> {
    let (wav, duration_sec, peak_db, rms_db) =
        decode_audio_bytes(audio_bytes.as_ref(), ext_hint.as_deref()).map_err(Error::from_reason)?;
    Ok(DecodedAudio {
        ok: true,
        engine: "rust-symphonia".to_string(),
        sample_rate: TARGET_SR,
        duration_sec,
        peak_db,
        rms_db,
        wav_bytes: Buffer::from(wav),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_decode_44k_wav_to_16k_mono() {
        // Synthesize 0.25s 440Hz sine wave at 44100 Hz
        let sr = 44_100u32;
        let samples: Vec<f32> = (0..(sr / 4))
            .map(|i| 0.5 * (2.0 * std::f32::consts::PI * 440.0 * (i as f32) / (sr as f32)).sin())
            .collect();
        let src_wav = encode_wav_pcm16(&samples, sr);
        let (out_wav, dur, peak_db, rms_db) = decode_audio_bytes(&src_wav, Some("wav")).unwrap();
        assert!(out_wav.starts_with(b"RIFF"));
        assert!((dur - 0.25).abs() < 0.03, "expected ~0.25s, got {dur}");
        assert!(peak_db > -10.0 && peak_db < -4.0, "peak_db={peak_db}");
        assert!(rms_db > -15.0 && rms_db < -7.0, "rms_db={rms_db}");
    }
}
