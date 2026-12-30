const api = typeof browser !== "undefined" ? browser : chrome;
const statusEl = document.getElementById("status");
const grantBtn = document.getElementById("grantBtn");

async function requestMic() {
  grantBtn.disabled = true;
  statusEl.className = "";
  statusEl.textContent = "Waiting for browser permission prompt...";
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    statusEl.className = "ok";
    statusEl.textContent = "Microphone access granted! You can now pick your microphone and dictate in Remora Side Panel.";
    try { api.runtime.sendMessage({ type: "mic_perm_granted" }); } catch {}
    setTimeout(() => window.close(), 900);
  } catch (err) {
    grantBtn.disabled = false;
    statusEl.className = "err";
    const name = err?.name || "Error";
    statusEl.textContent = `Could not access microphone (${name}). Check your browser's site/microphone settings for this extension and click Allow Microphone again.`;
  }
}

grantBtn.addEventListener("click", requestMic);
requestMic();
