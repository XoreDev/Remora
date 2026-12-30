// fswatch.rs — Zero-CPU OS-event download watcher powered by the `notify` crate.
// Replaces 200ms Node directory polling for `wait({ download: true })`.

use napi::bindgen_prelude::*;
use napi_derive::napi;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime};

#[napi(object)]
pub struct DownloadWatchResult {
    pub ok: bool,
    pub engine: String,
    pub name: Option<String>,
    pub path: Option<String>,
    pub bytes: Option<f64>,
    pub elapsed_ms: u32,
    pub error: Option<String>,
}

fn is_temp_download(name: &str) -> bool {
    let l = name.to_lowercase();
    l.starts_with('.')
        || l.ends_with(".crdownload")
        || l.ends_with(".part")
        || l.ends_with(".download")
        || l.ends_with(".tmp")
        || l.ends_with(".opdownload")
}

fn snapshot_dir(dir: &Path) -> HashMap<String, SystemTime> {
    let mut map = HashMap::new();
    if let Ok(rd) = fs::read_dir(dir) {
        for entry in rd.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    if let (Some(name), Ok(mt)) = (entry.file_name().to_str(), meta.modified()) {
                        map.insert(name.to_string(), mt);
                    }
                }
            }
        }
    }
    map
}

fn find_completed_new(dir: &Path, baseline: &HashMap<String, SystemTime>, seen: &mut HashMap<String, (u64, Instant)>) -> Option<(String, PathBuf, u64)> {
    let rd = fs::read_dir(dir).ok()?;
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_temp_download(&name) {
            continue;
        }
        let full = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() || meta.len() == 0 {
            continue;
        }
        if let (Some(prev_mt), Ok(curr_mt)) = (baseline.get(&name), meta.modified()) {
            if curr_mt <= *prev_mt {
                continue;
            }
        }
        let sz = meta.len();
        match seen.get(&name) {
            Some(&(prev_sz, at)) if prev_sz == sz && at.elapsed() >= Duration::from_millis(280) => {
                return Some((name, full, sz));
            }
            Some(&(prev_sz, _)) if prev_sz == sz => {}
            _ => {
                seen.insert(name, (sz, Instant::now()));
            }
        }
    }
    None
}

pub struct WatchDownloadTask {
    dir: PathBuf,
    timeout_ms: u64,
}

#[napi]
impl Task for WatchDownloadTask {
    type Output = DownloadWatchResult;
    type JsValue = DownloadWatchResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let t0 = Instant::now();
        if !self.dir.exists() {
            return Ok(DownloadWatchResult {
                ok: false,
                engine: "rust-notify".to_string(),
                name: None,
                path: None,
                bytes: None,
                elapsed_ms: 0,
                error: Some(format!("Downloads folder not found: {}", self.dir.display())),
            });
        }
        let baseline = snapshot_dir(&self.dir);
        let mut seen: HashMap<String, (u64, Instant)> = HashMap::new();
        let (tx, rx) = mpsc::channel();
        let mut watcher: RecommendedWatcher = notify::recommended_watcher(move |res| {
            let _ = tx.send(res);
        })
        .map_err(|e| Error::from_reason(format!("notify watcher failed: {e}")))?;
        watcher
            .watch(&self.dir, RecursiveMode::NonRecursive)
            .map_err(|e| Error::from_reason(format!("watch dir failed: {e}")))?;

        let deadline = t0 + Duration::from_millis(self.timeout_ms.clamp(500, 300_000));
        while Instant::now() < deadline {
            if let Some((name, path, bytes)) = find_completed_new(&self.dir, &baseline, &mut seen) {
                return Ok(DownloadWatchResult {
                    ok: true,
                    engine: "rust-notify".to_string(),
                    name: Some(name),
                    path: Some(path.to_string_lossy().into_owned()),
                    bytes: Some(bytes as f64),
                    elapsed_ms: t0.elapsed().as_millis() as u32,
                    error: None,
                });
            }
            let wait = if seen.is_empty() {
                deadline.saturating_duration_since(Instant::now()).min(Duration::from_millis(400))
            } else {
                Duration::from_millis(120)
            };
            let _ = rx.recv_timeout(wait);
        }

        Ok(DownloadWatchResult {
            ok: false,
            engine: "rust-notify".to_string(),
            name: None,
            path: None,
            bytes: None,
            elapsed_ms: t0.elapsed().as_millis() as u32,
            error: Some(format!(
                "No completed download detected in {} within {}s.",
                self.dir.display(),
                self.timeout_ms / 1000
            )),
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn watch_download(dir: String, timeout_ms: Option<u32>) -> AsyncTask<WatchDownloadTask> {
    AsyncTask::new(WatchDownloadTask {
        dir: PathBuf::from(dir),
        timeout_ms: timeout_ms.unwrap_or(30_000) as u64,
    })
}
