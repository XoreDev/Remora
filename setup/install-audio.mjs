#!/usr/bin/env node
// Sets up Remora's local speech-to-text environment (~/.remora/stt-venv) with
// mlx-whisper (Apple Silicon Metal GPU) or faster-whisper (CUDA on NVIDIA GPUs, CPU int8 fallback)
// and verifies ffmpeg + worker self-test.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const WORKER = path.join(REPO, "server", "stt_worker.py");
const DIR = process.env.REMORA_DIR || path.join(os.homedir(), ".remora");
const VENV = path.join(DIR, "stt-venv");
const VENV_PY = process.platform === "win32"
  ? path.join(VENV, "Scripts", "python.exe")
  : path.join(VENV, "bin", "python");

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: false, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited with code ${r.status}`);
};

const hasCmd = (cmd, args = ["--version"]) => {
  const r = spawnSync(cmd, args, { stdio: "pipe", shell: false });
  return !r.error && r.status === 0;
};

const findBin = (name, extraPaths = []) => {
  if (hasCmd(name, [name === "ffmpeg" ? "-version" : "--version"])) return name;
  for (const p of extraPaths) {
    if (fs.existsSync(p) && hasCmd(p, [name === "ffmpeg" ? "-version" : "--version"])) return p;
  }
  return null;
};

const MAC_BINS = (n) => process.platform === "darwin" ? [`/opt/homebrew/bin/${n}`, `/usr/local/bin/${n}`, `/opt/local/bin/${n}`] : [];

console.log("[remora-audio] Checking ffmpeg...");
const ffmpegBin = findBin("ffmpeg", MAC_BINS("ffmpeg"));
if (!ffmpegBin) {
  console.error("[remora-audio] ffmpeg not found. Install it first (Windows: winget install Gyan.FFmpeg.Essentials | macOS: brew install ffmpeg | Linux: apt install ffmpeg).");
  process.exit(1);
}
console.log(`[remora-audio] ffmpeg OK (${ffmpegBin}).`);

const isAppleSilicon = process.platform === "darwin" && process.arch === "arm64";
const hasNvidia = !isAppleSilicon && hasCmd("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"]);
console.log(`[remora-audio] Hardware: ${isAppleSilicon ? "Apple Silicon Metal (mlx-whisper)" : hasNvidia ? "NVIDIA CUDA (faster-whisper)" : "CPU mode (faster-whisper int8)"}`);

fs.mkdirSync(DIR, { recursive: true });
const uvBin = findBin("uv", MAC_BINS("uv"));
if (!fs.existsSync(VENV_PY)) {
  console.log(`[remora-audio] Creating isolated venv at ${VENV}...`);
  if (uvBin) {
    run(uvBin, ["venv", VENV]);
  } else {
    const py = process.platform === "win32" && fs.existsSync("C:\\Users\\Xore\\AppData\\Local\\Programs\\Python\\Python313\\python.exe")
      ? "C:\\Users\\Xore\\AppData\\Local\\Programs\\Python\\Python313\\python.exe"
      : (findBin("python3", MAC_BINS("python3")) || findBin("python") || "python3");
    run(py, ["-m", "venv", VENV]);
  }
}

const installPkgs = (pkgs) => {
  console.log(`[remora-audio] Installing ${pkgs.join(", ")}...`);
  if (uvBin) run(uvBin, ["pip", "install", "--python", VENV_PY, ...pkgs]);
  else run(VENV_PY, ["-m", "pip", "install", "--upgrade", ...pkgs]);
};

if (isAppleSilicon) {
  try {
    installPkgs(["mlx-whisper", "numpy"]);
  } catch (e) {
    console.warn(`[remora-audio] mlx-whisper install failed (${e.message}); falling back to faster-whisper CPU...`);
    installPkgs(["faster-whisper"]);
  }
} else {
  const pkgs = ["faster-whisper"];
  if (hasNvidia) pkgs.push("nvidia-cublas-cu12", "nvidia-cudnn-cu12");
  installPkgs(pkgs);
}

console.log("[remora-audio] Verifying worker startup...");
const probe = spawnSync(VENV_PY, [WORKER], {
  input: JSON.stringify({ id: 1, cmd: "ping" }) + "\n" + JSON.stringify({ id: 2, cmd: "quit" }) + "\n",
  encoding: "utf8",
  timeout: 30_000,
});
if (probe.status !== 0) {
  console.error("[remora-audio] Worker verification failed:\n", probe.stderr || probe.stdout);
  process.exit(1);
}
console.log("[remora-audio] Worker OK:", probe.stdout.trim());
