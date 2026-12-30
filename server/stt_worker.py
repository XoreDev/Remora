#!/usr/bin/env python3
"""
Remora local speech-to-text worker (JSON-lines over stdio).
Runs mlx-whisper on Apple Silicon Metal GPU (macOS arm64) or faster-whisper on CUDA (RTX GPU),
falling back cleanly to CPU int8.
Kept warm while actively listening and shut down by server/audio.mjs after idle timeout.
"""
import json
import os
import platform
import sys
import time
import wave
import numpy as np


def load_pcm_wav_16k(wav_path):
    """Read 16kHz mono 16-bit PCM WAV directly into float32 numpy array (bypasses PyAV version quirks)."""
    with wave.open(wav_path, "rb") as wf:
        ch = wf.getnchannels()
        sr = wf.getframerate()
        sw = wf.getsampwidth()
        raw = wf.readframes(wf.getnframes())
    if sw != 2 or sr != 16000:
        return wav_path
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        arr = arr.reshape(-1, ch).mean(axis=1)
    return arr


def add_cuda_dll_dirs():
    """Ensure pip-installed NVIDIA cuBLAS / cuDNN DLLs are discoverable on Windows."""
    if os.name != "nt":
        return
    try:
        import site
        roots = list(site.getsitepackages()) + [site.getusersitepackages()]
    except Exception:
        roots = []
    for root in roots:
        nvidia = os.path.join(root, "nvidia")
        if not os.path.isdir(nvidia):
            continue
        for sub in ("cublas", "cudnn", "cuda_runtime"):
            bindir = os.path.join(nvidia, sub, "bin")
            if os.path.isdir(bindir):
                try:
                    os.add_dll_directory(bindir)
                except Exception:
                    pass
                os.environ["PATH"] = bindir + os.pathsep + os.environ.get("PATH", "")


def detect_backend():
    forced = os.environ.get("REMORA_STT_DEVICE", "").strip().lower()
    if forced in ("mlx", "metal", "mps"):
        return "mlx"
    if forced in ("cuda", "cpu"):
        return forced
    if sys.platform == "darwin" and platform.machine().lower() in ("arm64", "aarch64"):
        try:
            import mlx_whisper  # noqa: F401
            return "mlx"
        except Exception:
            pass
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda"
    except Exception:
        pass
    return "cpu"


def resolve_mlx_repo(model_name):
    if "/" in model_name:
        return model_name
    mapping = {
        "large-v3-turbo": "mlx-community/whisper-large-v3-turbo",
        "turbo": "mlx-community/whisper-large-v3-turbo",
        "small": "mlx-community/whisper-small-mlx",
        "base": "mlx-community/whisper-base-mlx",
        "tiny": "mlx-community/whisper-tiny-mlx",
        "medium": "mlx-community/whisper-medium-mlx",
        "large-v3": "mlx-community/whisper-large-v3-mlx",
    }
    return mapping.get(model_name, "mlx-community/whisper-large-v3-turbo")


def main():
    add_cuda_dll_dirs()
    backend = detect_backend()

    if backend == "mlx":
        import mlx_whisper
        raw_model = os.environ.get("REMORA_STT_MODEL", "").strip() or "large-v3-turbo"
        mlx_repo = resolve_mlx_repo(raw_model)
        active_device = "mlx-metal"
        warmed = False

        def warm_mlx():
            nonlocal warmed
            if not warmed:
                # Tiny 0.2s silent buffer warms weights & Metal shaders on preload
                mlx_whisper.transcribe(np.zeros(3200, dtype=np.float32), path_or_hf_repo=mlx_repo)
                warmed = True

        if "--preload" in sys.argv:
            warm_mlx()

        sys.stdout.write(json.dumps({"ready": True, "device": active_device, "model": mlx_repo}) + "\n")
        sys.stdout.flush()

        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req = {}
            try:
                req = json.loads(line)
                req_id = req.get("id")
                if req.get("cmd") == "ping":
                    resp = {"id": req_id, "ok": True, "device": active_device, "model": mlx_repo, "loaded": warmed}
                elif req.get("cmd") == "warmup":
                    t0 = time.perf_counter()
                    warm_mlx()
                    resp = {"id": req_id, "ok": True, "device": active_device, "model": mlx_repo, "loaded": True, "loadMs": int((time.perf_counter() - t0) * 1000)}
                elif req.get("cmd") == "quit":
                    sys.stdout.write(json.dumps({"id": req_id, "ok": True}) + "\n")
                    sys.stdout.flush()
                    break
                else:
                    wav = req.get("wav")
                    if not wav or not os.path.isfile(wav):
                        raise FileNotFoundError(f"WAV file not found: {wav}")
                    t0 = time.perf_counter()
                    lang = req.get("language") or None
                    audio_in = load_pcm_wav_16k(wav)
                    dur = round(len(audio_in) / 16000.0, 2) if isinstance(audio_in, np.ndarray) else 0.0
                    res = mlx_whisper.transcribe(audio_in, path_or_hf_repo=mlx_repo, language=lang)
                    warmed = True
                    segments = []
                    for s in (res.get("segments") or []):
                        txt = (s.get("text") or "").strip()
                        if txt:
                            segments.append({
                                "start": round(float(s.get("start", 0.0)), 2),
                                "end": round(float(s.get("end", 0.0)), 2),
                                "text": txt,
                            })
                    infer_ms = int((time.perf_counter() - t0) * 1000)
                    resp = {
                        "id": req_id,
                        "ok": True,
                        "text": (res.get("text") or "").strip(),
                        "language": res.get("language") or lang,
                        "languageProb": 1.0,
                        "durationSec": dur,
                        "segments": segments,
                        "inferMs": infer_ms,
                        "device": active_device,
                        "model": mlx_repo,
                    }
            except Exception as e:
                resp = {"id": req.get("id"), "ok": False, "error": str(e)}
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()
        return

    from faster_whisper import WhisperModel

    device = backend
    default_model = "large-v3-turbo" if device == "cuda" else "small"
    model_name = os.environ.get("REMORA_STT_MODEL", "").strip() or default_model
    compute_type = os.environ.get("REMORA_STT_COMPUTE", "").strip() or ("float16" if device == "cuda" else "int8")

    model = None
    active_device = device
    active_compute = compute_type

    warmed = False

    def load_model():
        nonlocal model, active_device, active_compute, warmed
        if model is not None:
            return model
        try:
            model = WhisperModel(model_name, device=active_device, compute_type=active_compute)
        except Exception:
            if active_device == "cuda":
                active_device = "cpu"
                active_compute = "int8"
                model = WhisperModel(os.environ.get("REMORA_STT_MODEL", "").strip() or "small", device="cpu", compute_type="int8")
            else:
                raise
        return model

    def warm_model():
        nonlocal warmed
        m = load_model()
        if not warmed:
            # Tiny 0.2s silent forward pass initializes cuBLAS / CTranslate2 kernels so first real clip is ~150ms.
            try:
                segs, _ = m.transcribe(np.zeros(3200, dtype=np.float32), beam_size=1, vad_filter=False, without_timestamps=True)
                for _ in segs:
                    pass
            except Exception:
                pass
            warmed = True
        return m

    if "--preload" in sys.argv:
        warm_model()

    sys.stdout.write(json.dumps({"ready": True, "device": active_device, "model": model_name}) + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("cmd") == "ping":
                resp = {"id": req_id, "ok": True, "device": active_device, "model": model_name, "loaded": model is not None and warmed}
            elif req.get("cmd") == "warmup":
                t0 = time.perf_counter()
                warm_model()
                resp = {"id": req_id, "ok": True, "device": active_device, "model": model_name, "loaded": True, "loadMs": int((time.perf_counter() - t0) * 1000)}
            elif req.get("cmd") == "quit":
                sys.stdout.write(json.dumps({"id": req_id, "ok": True}) + "\n")
                sys.stdout.flush()
                break
            else:
                wav = req.get("wav")
                if not wav or not os.path.isfile(wav):
                    raise FileNotFoundError(f"WAV file not found: {wav}")
                t0 = time.perf_counter()
                m = load_model()
                lang = req.get("language") or None
                fast = bool(req.get("fast"))
                audio_in = load_pcm_wav_16k(wav)
                dur_sec = (len(audio_in) / 16000.0) if isinstance(audio_in, np.ndarray) else 999.0
                use_vad = not (fast and dur_sec < 15.0)
                t_kwargs = {
                    "language": lang,
                    "beam_size": int(req.get("beamSize") or 1),
                    "vad_filter": use_vad,
                }
                if use_vad:
                    t_kwargs["vad_parameters"] = {"min_silence_duration_ms": 350}
                if fast:
                    t_kwargs["condition_on_previous_text"] = False
                    t_kwargs["without_timestamps"] = True
                seg_iter, info = m.transcribe(audio_in, **t_kwargs)
                warmed = True
                segments = []
                parts = []
                for s in seg_iter:
                    txt = (s.text or "").strip()
                    if txt:
                        parts.append(txt)
                        segments.append({
                            "start": round(float(s.start), 2),
                            "end": round(float(s.end), 2),
                            "text": txt,
                        })
                infer_ms = int((time.perf_counter() - t0) * 1000)
                resp = {
                    "id": req_id,
                    "ok": True,
                    "text": " ".join(parts).strip(),
                    "language": getattr(info, "language", None),
                    "languageProb": round(float(getattr(info, "language_probability", 0.0)), 3),
                    "durationSec": round(float(getattr(info, "duration", 0.0)), 2),
                    "segments": segments,
                    "inferMs": infer_ms,
                    "device": active_device,
                    "model": model_name,
                }
        except Exception as e:
            resp = {"id": req.get("id"), "ok": False, "error": str(e)}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
