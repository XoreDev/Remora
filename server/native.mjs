// Remora v2.0 Optional Rust Native Addon Loader (@remora-mcp/native via napi-rs).
// Loads precompiled platform-specific .node binaries (or a local native/ build) with 100% graceful
// pure-JS fallback when unavailable or when REMORA_NO_NATIVE=1 is set.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const require = createRequire(import.meta.url);

const PLATFORM_PACKAGES = {
  "win32-x64": "@remora-mcp/native-win32-x64-msvc",
  "win32-arm64": "@remora-mcp/native-win32-arm64-msvc",
  "darwin-arm64": "@remora-mcp/native-darwin-arm64",
  "darwin-x64": "@remora-mcp/native-darwin-x64",
  "linux-x64": "@remora-mcp/native-linux-x64-gnu",
  "linux-arm64": "@remora-mcp/native-linux-arm64-gnu",
};

function tryLoadBinding() {
  if (process.env.REMORA_NO_NATIVE === "1") {
    return { binding: null, source: null, reason: "disabled via REMORA_NO_NATIVE=1" };
  }
  const key = `${process.platform}-${process.arch}`;
  const candidates = [];

  // 1. Local compiled native/ binary (development & monorepo checkouts)
  const localDir = path.join(REPO_ROOT, "native");
  const localNames = [
    `remora-native.${process.platform}-${process.arch}-msvc.node`,
    `remora-native.${process.platform}-${process.arch}-gnu.node`,
    `remora-native.${process.platform}-${process.arch}.node`,
    "remora-native.node",
    path.join("target", "release", "remora_native.dll"),
    path.join("target", "release", "libremora_native.dylib"),
    path.join("target", "release", "libremora_native.so"),
  ];
  for (const name of localNames) {
    const full = path.join(localDir, name);
    if (fs.existsSync(full)) candidates.push({ label: `local:${name}`, load: () => require(full) });
  }

  // 2. Installed platform optionalDependency package
  const pkg = PLATFORM_PACKAGES[key];
  if (pkg) candidates.push({ label: pkg, load: () => require(pkg) });
  candidates.push({ label: "@remora-mcp/native", load: () => require("@remora-mcp/native") });

  let lastErr = null;
  for (const c of candidates) {
    try {
      const mod = c.load();
      if (mod && typeof mod.capabilities === "function") {
        return { binding: mod, source: c.label, reason: null };
      }
    } catch (e) {
      lastErr = e;
    }
  }
  return {
    binding: null,
    source: null,
    reason: lastErr ? `not loaded (${lastErr.code || lastErr.message?.slice(0, 80)})` : `no native binary for ${key}`,
  };
}

let cached = null;

export function getNative() {
  if (cached) return cached;
  const { binding, source, reason } = tryLoadBinding();
  const caps = binding ? binding.capabilities() : {
    vision: false,
    ocr: false,
    osFallback: false,
    pdf: false,
    audioDecode: false,
    fsWatch: false,
    platform: `${process.platform}-${process.arch}`,
  };

  cached = {
    available: !!binding,
    source,
    reason,
    capabilities: caps,
    binding,
    status() {
      return {
        available: !!binding,
        ...(source ? { source } : { reason }),
        capabilities: caps,
      };
    },
  };
  return cached;
}

export function resetNativeCacheForTests() {
  cached = null;
}
