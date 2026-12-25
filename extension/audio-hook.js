// Remora Engine A — Instant Media & Voice-Note Audio Hook (MAIN world, injected on demand).
// Captures decrypted/blob voice notes in <300 ms without waiting for real-time playback by observing
// URL.createObjectURL(Blob) and AudioContext.prototype.decodeAudioData(ArrayBuffer), plus direct
// <audio>/<video> src fetching. Bounded ring buffer (8 clips, 15 MB max). disarm() restores originals.
(() => {
  const KEY = Symbol.for("remora.audio");
  if (window[KEY]) return;

  const MAX_CLIPS = 8;
  const MAX_BYTES = 15 * 1024 * 1024;
  const st = { armed: false, seq: 0, clips: [], totalBytes: 0 };

  const toBase64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  };

  const sniffAudioMime = (buf, hint = "") => {
    const h = String(hint || "").toLowerCase();
    if (/^(audio|video)\//.test(h)) return h.split(";")[0];
    const b = new Uint8Array(buf, 0, Math.min(buf.byteLength, 16));
    if (b.length >= 4) {
      if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return "audio/ogg";
      if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return "audio/wav";
      if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) return "audio/flac";
      if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "audio/webm";
      if ((b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "audio/mpeg";
      if (b.length >= 8 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return "audio/mp4";
    }
    return "";
  };

  const pushClip = (buf, mime, source, url = "") => {
    if (!buf || buf.byteLength < 512 || buf.byteLength > MAX_BYTES) return;
    const detected = sniffAudioMime(buf, mime);
    if (!detected) return;
    while (st.clips.length >= MAX_CLIPS || (st.clips.length && st.totalBytes + buf.byteLength > MAX_BYTES)) {
      const old = st.clips.shift();
      st.totalBytes -= old.size;
    }
    const clip = { id: ++st.seq, mime: detected, size: buf.byteLength, buf, source, url, at: Date.now() };
    st.clips.push(clip);
    st.totalBytes += buf.byteLength;
  };

  const orig = {
    createObjectURL: URL.createObjectURL.bind(URL),
    rawCreateObjectURL: URL.createObjectURL,
    decodeAudioData: (window.BaseAudioContext || window.AudioContext)?.prototype?.decodeAudioData,
  };
  const AudioProto = (window.BaseAudioContext || window.AudioContext)?.prototype;
  let wrappedUrl = false;
  let wrappedDecode = false;

  const oursCreateObjectURL = function (obj) {
    const out = orig.rawCreateObjectURL.apply(this, arguments);
    if (st.armed && obj instanceof Blob && obj.size >= 512 && obj.size <= MAX_BYTES) {
      const t = (obj.type || "").toLowerCase();
      if (!t || /^(audio|video)\/|application\/octet-stream/.test(t)) {
        obj.arrayBuffer().then((buf) => pushClip(buf, t, "object_url", out)).catch(() => {});
      }
    }
    return out;
  };

  const oursDecodeAudioData = function (audioData) {
    if (st.armed && audioData instanceof ArrayBuffer && audioData.byteLength >= 512 && audioData.byteLength <= MAX_BYTES) {
      try {
        const copy = audioData.slice(0);
        pushClip(copy, "", "decode_audio_data");
      } catch {}
    }
    return orig.decodeAudioData.apply(this, arguments);
  };

  function arm() {
    st.armed = true;
    if (!wrappedUrl) {
      orig.rawCreateObjectURL = URL.createObjectURL;
      URL.createObjectURL = oursCreateObjectURL;
      wrappedUrl = true;
    }
    if (AudioProto && orig.decodeAudioData && !wrappedDecode) {
      orig.decodeAudioData = AudioProto.decodeAudioData;
      AudioProto.decodeAudioData = oursDecodeAudioData;
      wrappedDecode = true;
    }
    return { armed: true, clips: st.clips.length };
  }

  function disarm() {
    st.armed = false;
    st.clips = [];
    st.totalBytes = 0;
    if (wrappedUrl && URL.createObjectURL === oursCreateObjectURL) {
      URL.createObjectURL = orig.rawCreateObjectURL;
      wrappedUrl = false;
    }
    if (wrappedDecode && AudioProto && AudioProto.decodeAudioData === oursDecodeAudioData) {
      AudioProto.decodeAudioData = orig.decodeAudioData;
      wrappedDecode = false;
    }
    return { armed: false };
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function fetchSrc(src, durationHint = null, source = "element_src") {
    if (!src) return null;
    try {
      const res = await fetch(src);
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      const mime = sniffAudioMime(buf, res.headers.get("content-type") || "") || "audio/webm";
      if (buf.byteLength < 256) return null;
      return {
        ok: true,
        engine: "voice_note",
        source,
        mime,
        size: buf.byteLength,
        duration: durationHint,
        base64: toBase64(buf),
      };
    } catch {
      return null;
    }
  }

  function findPlayButton(el) {
    if (!el) return null;
    for (let p = el, i = 0; p && i < 6; p = p.parentElement, i++) {
      const btn = p.querySelector(
        'button[aria-label*="play" i], [role="button"][aria-label*="play" i], button[title*="play" i], button'
      );
      if (btn) {
        const r = btn.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return btn;
      }
    }
    return null;
  }

  async function grab({ ref = null, silent = true, waitMs = 3500 } = {}) {
    arm();
    const reg = window[Symbol.for("remora.refs")];
    let el = ref != null ? reg?.byId.get(String(ref))?.deref?.() : null;
    if (el && !el.isConnected) el = null;
    if (!el) {
      const all = [...document.querySelectorAll("audio, video")].filter((m) => m.isConnected);
      // Prefer the newest audio element (chat feeds append at the bottom).
      const audios = all.filter((m) => m.tagName === "AUDIO");
      el = audios[audios.length - 1] || all[all.length - 1] || null;
    }

    const durOf = (m) => (m && Number.isFinite(m.duration) && m.duration > 0 ? Math.round(m.duration * 10) / 10 : null);

    // Fast path 1: element already has a readable src / blob: URL.
    const existingSrc = el?.currentSrc || el?.src || el?.querySelector?.("source")?.src || "";
    if (existingSrc) {
      const got = await fetchSrc(existingSrc, durOf(el), "element_src");
      if (got) return got;
    }

    // Fast path 2: recent clip already captured in the hook ring buffer (within last 15s).
    const recent = st.clips[st.clips.length - 1];
    if (recent && Date.now() - recent.at < 15_000) {
      return {
        ok: true,
        engine: "voice_note",
        source: recent.source,
        mime: recent.mime,
        size: recent.size,
        duration: durOf(el),
        base64: toBase64(recent.buf),
      };
    }

    // Fast path 3: lazy-decrypted voice note (e.g. Snapchat Web). Click Play (optionally muted),
    // wait for src or decodeAudioData/objectURL hook to receive the bytes, then pause playback.
    const markSeq = st.seq;
    const prevMuted = el ? el.muted : false;
    const btn = findPlayButton(el);
    if (el && silent) { try { el.muted = true; } catch {} }
    if (btn) {
      try { btn.click(); } catch {}
    } else if (el && typeof el.play === "function") {
      try { await el.play().catch(() => {}); } catch {}
    }

    const deadline = Date.now() + Math.min(Math.max(waitMs, 500), 8000);
    let captured = null;
    while (Date.now() < deadline) {
      const newest = st.clips[st.clips.length - 1];
      if (newest && newest.id > markSeq) {
        captured = {
          ok: true,
          engine: "voice_note",
          source: newest.source,
          mime: newest.mime,
          size: newest.size,
          duration: durOf(el),
          base64: toBase64(newest.buf),
        };
        break;
      }
      const nowSrc = el?.currentSrc || el?.src || "";
      if (nowSrc && nowSrc !== existingSrc) {
        const got = await fetchSrc(nowSrc, durOf(el), "lazy_element_src");
        if (got) { captured = got; break; }
      }
      await sleep(80);
    }

    // Restore playback/mute cleanly so the user isn't blasted with background audio.
    if (el) {
      try { el.pause(); } catch {}
      try { el.muted = prevMuted; } catch {}
    }
    if (captured) return captured;
    return {
      ok: false,
      error: el
        ? "Audio element found, but its media bytes weren't readable directly (may be DRM or WebRTC). Use 'Listen to this tab' in Remora's popup for universal tab audio capture."
        : "No <audio> or <video> voice note found on this page. Use 'Listen to this tab' in Remora's popup to capture live tab sound.",
    };
  }

  Object.defineProperty(window, KEY, {
    value: { arm, disarm, grab, status: () => ({ armed: st.armed, clips: st.clips.length, totalBytes: st.totalBytes }) },
    configurable: false,
  });
})();
