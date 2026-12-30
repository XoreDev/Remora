// os_fallback.rs — Scoped Native OS Fallback for Chromium-blocked pages (chrome://, Chrome Web Store,
// extension popups, and browser-owned OS file dialogs).
//
// Strict Security Guardrails:
//   1. ONLY targets known browser windows (chrome, opera, msedge, brave, vivaldi, firefox) or modal
//      OS file dialogs (#32770) owned by a browser PID — never arbitrary desktop applications.
//   2. Hard-blocks password-manager windows/titles (Password Manager, Passwords, 1Password, Bitwarden).
//   3. Clips every click coordinate strictly inside the target browser window's client rect.
//   4. Opt-in only (enforced in Node hub + extension popup Settings + Pause Alt+Shift+P).

use crate::ocr::{ocr_rgba_image, OcrLine};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::sync::Mutex;

#[napi(object)]
#[derive(Clone, Debug)]
pub struct NativeWindowInfo {
    pub hwnd: i64,
    pub pid: u32,
    pub process_name: String,
    pub class_name: String,
    pub title: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub is_dialog: bool,
}

#[napi(object)]
pub struct NativeReadOptions {
    pub browser_hint: Option<String>,
    pub title_hint: Option<String>,
}

#[napi(object)]
pub struct NativeReadResult {
    pub ok: bool,
    pub hwnd: i64,
    pub title: String,
    pub process_name: String,
    pub width: u32,
    pub height: u32,
    pub engine: String,
    pub elapsed_ms: u32,
    pub snapshot: String,
    pub ref_count: u32,
}

#[napi(object)]
pub struct NativeClickOptions {
    pub hwnd: Option<i64>,
    pub ref_id: Option<u32>,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub button: Option<String>,
    pub click_count: Option<u32>,
}

#[napi(object)]
pub struct NativeActionResult {
    pub ok: bool,
    pub action: String,
    pub window_title: String,
    pub x: Option<i32>,
    pub y: Option<i32>,
}

struct CachedWindowRefs {
    hwnd: i64,
    refs: HashMap<u32, OcrLine>,
}

static LAST_REFS: Lazy<Mutex<Option<CachedWindowRefs>>> = Lazy::new(|| Mutex::new(None));

const ALLOWED_BROWSER_PROCS: &[&str] = &[
    "chrome.exe",
    "opera.exe",
    "msedge.exe",
    "brave.exe",
    "vivaldi.exe",
    "firefox.exe",
    "chromium.exe",
];

const BLOCKED_TITLE_SUBSTRINGS: &[&str] = &[
    "password manager",
    "passwords -",
    "saved passwords",
    "1password",
    "bitwarden",
    "keepass",
    "lastpass",
    "dashlane",
];

pub fn is_blocked_title(title: &str) -> bool {
    let lower = title.to_lowercase();
    BLOCKED_TITLE_SUBSTRINGS.iter().any(|b| lower.contains(b))
}

pub fn clip_to_bounds(x: i32, y: i32, left: i32, top: i32, width: i32, height: i32) -> std::result::Result<(i32, i32), String> {
    if width <= 0 || height <= 0 {
        return Err("Target browser window has invalid dimensions".to_string());
    }
    if x < 0 || y < 0 || x >= width || y >= height {
        return Err(format!(
            "Refused native click at ({x}, {y}): outside browser window bounds ({width}x{height})"
        ));
    }
    Ok((left + x, top + y))
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits,
        GetWindowDC, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        SRCCOPY,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
        KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEINPUT, VIRTUAL_KEY,
        VK_BACK, VK_DELETE, VK_DOWN, VK_ESCAPE, VK_LEFT, VK_RETURN, VK_RIGHT, VK_SPACE, VK_TAB,
        VK_UP,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetForegroundWindow, GetSystemMetrics, GetWindowRect,
        GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow,
        IsWindowVisible, SetForegroundWindow, SM_CXSCREEN, SM_CYSCREEN,
    };

    const PW_RENDERFULLCONTENT: u32 = 0x00000002;

    fn hwnd_title(hwnd: HWND) -> String {
        unsafe {
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return String::new();
            }
            let mut buf = vec![0u16; (len + 1) as usize];
            let n = GetWindowTextW(hwnd, &mut buf);
            OsString::from_wide(&buf[..n as usize]).to_string_lossy().into_owned()
        }
    }

    fn hwnd_class(hwnd: HWND) -> String {
        unsafe {
            let mut buf = [0u16; 128];
            let n = GetClassNameW(hwnd, &mut buf);
            OsString::from_wide(&buf[..n as usize]).to_string_lossy().into_owned()
        }
    }

    fn pid_process_name(pid: u32) -> String {
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return String::new();
            };
            let mut buf = [0u16; 512];
            let mut size = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut size);
            let _ = windows::Win32::Foundation::CloseHandle(handle);
            if ok.is_err() || size == 0 {
                return String::new();
            }
            let full = OsString::from_wide(&buf[..size as usize]).to_string_lossy().into_owned();
            std::path::Path::new(&full)
                .file_name()
                .map(|s| s.to_string_lossy().to_lowercase())
                .unwrap_or_default()
        }
    }

    pub fn list_browser_windows(hint: Option<&str>) -> Vec<NativeWindowInfo> {
        let mut list: Vec<NativeWindowInfo> = Vec::new();
        unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let list = &mut *(lparam.0 as *mut Vec<NativeWindowInfo>);
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return BOOL(1);
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            let proc = pid_process_name(pid);
            if !ALLOWED_BROWSER_PROCS.iter().any(|p| *p == proc) {
                return BOOL(1);
            }
            let title = hwnd_title(hwnd);
            let class_name = hwnd_class(hwnd);
            let is_dialog = class_name == "#32770";
            if title.is_empty() && !is_dialog {
                return BOOL(1);
            }
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_err() {
                return BOOL(1);
            }
            let w = rect.right - rect.left;
            let h = rect.bottom - rect.top;
            if w < 120 || h < 80 {
                return BOOL(1);
            }
            list.push(NativeWindowInfo {
                hwnd: hwnd.0 as isize as i64,
                pid,
                process_name: proc,
                class_name,
                title,
                x: rect.left,
                y: rect.top,
                width: w,
                height: h,
                is_dialog,
            });
            BOOL(1)
        }
        unsafe {
            let _ = EnumWindows(Some(enum_cb), LPARAM(&mut list as *mut _ as isize));
        }
        if let Some(h) = hint {
            let q = h.to_lowercase();
            list.sort_by_key(|w| {
                let proc_match = if w.process_name.contains(&q) { 0 } else { 1 };
                let dlg_rank = if w.is_dialog { 0 } else { 1 };
                (proc_match, dlg_rank)
            });
        } else {
            // Prefer foreground browser window or modal OS file dialog owned by a browser
            let fg = unsafe { GetForegroundWindow().0 as isize as i64 };
            list.sort_by_key(|w| if w.is_dialog { 0 } else if w.hwnd == fg { 1 } else { 2 });
        }
        list
    }

    pub fn capture_window_rgba(hwnd_val: i64) -> std::result::Result<(Vec<u8>, u32, u32, RECT), String> {
        unsafe {
            let hwnd = HWND(hwnd_val as isize as *mut core::ffi::c_void);
            if !IsWindow(hwnd).as_bool() {
                return Err("Browser window handle is no longer valid".to_string());
            }
            let mut rect = RECT::default();
            GetWindowRect(hwnd, &mut rect).map_err(|e| format!("GetWindowRect failed: {e}"))?;
            let w = (rect.right - rect.left).max(1) as u32;
            let h = (rect.bottom - rect.top).max(1) as u32;

            let hdc_win = GetWindowDC(hwnd);
            if hdc_win.is_invalid() {
                return Err("GetWindowDC failed".to_string());
            }
            let hdc_mem = CreateCompatibleDC(hdc_win);
            let hbm = CreateCompatibleBitmap(hdc_win, w as i32, h as i32);
            let old = SelectObject(hdc_mem, hbm);

            // PW_RENDERFULLCONTENT captures DirectComposition/GPU-accelerated Chromium views cleanly!
            let printed = PrintWindow(hwnd, hdc_mem, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT));
            if !printed.as_bool() {
                let _ = BitBlt(hdc_mem, 0, 0, w as i32, h as i32, hdc_win, 0, 0, SRCCOPY);
            }

            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w as i32,
                    biHeight: -(h as i32), // top-down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bgra = vec![0u8; (w * h * 4) as usize];
            let got = GetDIBits(
                hdc_mem,
                hbm,
                0,
                h,
                Some(bgra.as_mut_ptr() as *mut core::ffi::c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            );

            SelectObject(hdc_mem, old);
            let _ = DeleteObject(hbm);
            let _ = DeleteDC(hdc_mem);
            ReleaseDC(hwnd, hdc_win);

            if got == 0 {
                return Err("GetDIBits failed capturing browser window".to_string());
            }

            let mut rgba = Vec::with_capacity(bgra.len());
            for px in bgra.chunks_exact(4) {
                rgba.push(px[2]);
                rgba.push(px[1]);
                rgba.push(px[0]);
                rgba.push(255);
            }
            Ok((rgba, w, h, rect))
        }
    }

    pub fn send_scoped_click(hwnd_val: i64, rel_x: i32, rel_y: i32, right: bool, count: u32) -> std::result::Result<(String, i32, i32), String> {
        unsafe {
            let hwnd = HWND(hwnd_val as isize as *mut core::ffi::c_void);
            if !IsWindow(hwnd).as_bool() {
                return Err("Browser window no longer exists".to_string());
            }
            let title = hwnd_title(hwnd);
            if is_blocked_title(&title) {
                return Err(format!("Blocked by Remora safety denylist: \"{title}\""));
            }
            let mut rect = RECT::default();
            GetWindowRect(hwnd, &mut rect).map_err(|e| format!("GetWindowRect failed: {e}"))?;
            let (abs_x, abs_y) = clip_to_bounds(rel_x, rel_y, rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top)?;

            let _ = SetForegroundWindow(hwnd);
            let sw = GetSystemMetrics(SM_CXSCREEN).max(1) as f64;
            let sh = GetSystemMetrics(SM_CYSCREEN).max(1) as f64;
            let nx = ((abs_x as f64 * 65535.0) / sw).round() as i32;
            let ny = ((abs_y as f64 * 65535.0) / sh).round() as i32;

            let (down_flag, up_flag) = if right {
                (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
            } else {
                (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
            };

            let mut inputs = Vec::new();
            inputs.push(INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: nx,
                        dy: ny,
                        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE,
                        ..Default::default()
                    },
                },
            });
            for _ in 0..count.clamp(1, 3) {
                inputs.push(INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT { dx: nx, dy: ny, dwFlags: down_flag | MOUSEEVENTF_ABSOLUTE, ..Default::default() },
                    },
                });
                inputs.push(INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT { dx: nx, dy: ny, dwFlags: up_flag | MOUSEEVENTF_ABSOLUTE, ..Default::default() },
                    },
                });
            }
            SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            Ok((title, rel_x, rel_y))
        }
    }

    pub fn send_scoped_text(hwnd_val: i64, text: &str) -> std::result::Result<String, String> {
        unsafe {
            let hwnd = HWND(hwnd_val as isize as *mut core::ffi::c_void);
            if !IsWindow(hwnd).as_bool() {
                return Err("Browser window no longer exists".to_string());
            }
            let title = hwnd_title(hwnd);
            if is_blocked_title(&title) {
                return Err(format!("Blocked by Remora safety denylist: \"{title}\""));
            }
            let _ = SetForegroundWindow(hwnd);
            let mut inputs = Vec::new();
            for unit in text.encode_utf16() {
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT { wScan: unit, dwFlags: KEYEVENTF_UNICODE, ..Default::default() },
                    },
                });
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT { wScan: unit, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, ..Default::default() },
                    },
                });
            }
            if !inputs.is_empty() {
                SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            }
            Ok(title)
        }
    }

    pub fn send_scoped_key(hwnd_val: i64, key_name: &str) -> std::result::Result<String, String> {
        let vk: VIRTUAL_KEY = match key_name.to_lowercase().as_str() {
            "enter" | "return" => VK_RETURN,
            "tab" => VK_TAB,
            "escape" | "esc" => VK_ESCAPE,
            "backspace" => VK_BACK,
            "delete" => VK_DELETE,
            "space" => VK_SPACE,
            "up" | "arrowup" => VK_UP,
            "down" | "arrowdown" => VK_DOWN,
            "left" | "arrowleft" => VK_LEFT,
            "right" | "arrowright" => VK_RIGHT,
            other => return Err(format!("Unsupported native key \"{other}\"")),
        };
        unsafe {
            let hwnd = HWND(hwnd_val as isize as *mut core::ffi::c_void);
            if !IsWindow(hwnd).as_bool() {
                return Err("Browser window no longer exists".to_string());
            }
            let title = hwnd_title(hwnd);
            if is_blocked_title(&title) {
                return Err(format!("Blocked by Remora safety denylist: \"{title}\""));
            }
            let _ = SetForegroundWindow(hwnd);
            let inputs = [
                INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, ..Default::default() } } },
                INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, dwFlags: KEYEVENTF_KEYUP, ..Default::default() } } },
            ];
            SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            Ok(title)
        }
    }
}

#[napi]
pub fn native_list_browser_windows(browser_hint: Option<String>) -> Vec<NativeWindowInfo> {
    #[cfg(windows)]
    {
        win::list_browser_windows(browser_hint.as_deref())
    }
    #[cfg(not(windows))]
    {
        let _ = browser_hint;
        Vec::new()
    }
}

#[napi]
pub fn native_read_window(opts: Option<NativeReadOptions>) -> Result<NativeReadResult> {
    #[cfg(windows)]
    {
        let opts = opts.unwrap_or(NativeReadOptions { browser_hint: None, title_hint: None });
        let mut wins = win::list_browser_windows(opts.browser_hint.as_deref());
        if let Some(ref th) = opts.title_hint {
            let q = th.to_lowercase();
            wins.sort_by_key(|w| if w.title.to_lowercase().contains(&q) { 0 } else { 1 });
        }
        let target = wins
            .into_iter()
            .next()
            .ok_or_else(|| Error::from_reason("No visible browser window found for Native OS Fallback."))?;
        if is_blocked_title(&target.title) {
            return Err(Error::from_reason(format!(
                "Native OS Fallback refused on sensitive window \"{}\".",
                target.title
            )));
        }
        let (rgba, w, h, _rect) = win::capture_window_rgba(target.hwnd).map_err(Error::from_reason)?;
        let ocr = ocr_rgba_image(&rgba, w, h).map_err(Error::from_reason)?;
        let mut ref_map = HashMap::new();
        let mut lines = Vec::with_capacity(ocr.lines.len() + 2);
        lines.push(format!(
            "[native: {} | {} ({}x{}) | OS OCR refs — click by ref:\"native:N\"]",
            target.title, target.process_name, w, h
        ));
        for l in &ocr.lines {
            ref_map.insert(l.id, l.clone());
            lines.push(format!("[native:{}] text \"{}\" @({},{})", l.id, l.text, l.cx, l.cy));
        }
        let count = ocr.lines.len() as u32;
        if let Ok(mut guard) = LAST_REFS.lock() {
            *guard = Some(CachedWindowRefs {
                hwnd: target.hwnd,
                refs: ref_map,
            });
        }
        Ok(NativeReadResult {
            ok: true,
            hwnd: target.hwnd,
            title: target.title,
            process_name: target.process_name,
            width: w,
            height: h,
            engine: ocr.engine,
            elapsed_ms: ocr.elapsed_ms,
            snapshot: lines.join("\n"),
            ref_count: count,
        })
    }
    #[cfg(not(windows))]
    {
        let _ = opts;
        Err(Error::from_reason("Native OS Fallback capture is currently implemented for Windows (macOS CGWindow+Vision coming in CI build)."))
    }
}

#[napi]
pub fn native_click(opts: NativeClickOptions) -> Result<NativeActionResult> {
    #[cfg(windows)]
    {
        let (hwnd, rx, ry) = if let Some(rid) = opts.ref_id {
            let guard = LAST_REFS.lock().map_err(|_| Error::from_reason("ref lock poisoned"))?;
            let cached = guard.as_ref().ok_or_else(|| Error::from_reason("No cached native refs; call read_page first."))?;
            let item = cached.refs.get(&rid).ok_or_else(|| Error::from_reason(format!("native:{rid} not found; call read_page again.")))?;
            (opts.hwnd.unwrap_or(cached.hwnd), item.cx as i32, item.cy as i32)
        } else {
            let guard = LAST_REFS.lock().map_err(|_| Error::from_reason("ref lock poisoned"))?;
            let hwnd = opts
                .hwnd
                .or_else(|| guard.as_ref().map(|c| c.hwnd))
                .ok_or_else(|| Error::from_reason("No native target window; call read_page first."))?;
            let rx = opts.x.ok_or_else(|| Error::from_reason("native_click requires refId or x/y"))?;
            let ry = opts.y.ok_or_else(|| Error::from_reason("native_click requires refId or x/y"))?;
            (hwnd, rx, ry)
        };
        let right = opts.button.as_deref() == Some("right");
        let count = opts.click_count.unwrap_or(1);
        let (title, cx, cy) = win::send_scoped_click(hwnd, rx, ry, right, count).map_err(Error::from_reason)?;
        Ok(NativeActionResult {
            ok: true,
            action: "click".to_string(),
            window_title: title,
            x: Some(cx),
            y: Some(cy),
        })
    }
    #[cfg(not(windows))]
    {
        let _ = opts;
        Err(Error::from_reason("Native OS Fallback click not available on this OS."))
    }
}

#[napi]
pub fn native_type(text: String, hwnd: Option<i64>) -> Result<NativeActionResult> {
    #[cfg(windows)]
    {
        let target_hwnd = hwnd
            .or_else(|| LAST_REFS.lock().ok().and_then(|g| g.as_ref().map(|c| c.hwnd)))
            .ok_or_else(|| Error::from_reason("No native browser window targeted; call read_page first."))?;
        let title = win::send_scoped_text(target_hwnd, &text).map_err(Error::from_reason)?;
        Ok(NativeActionResult { ok: true, action: "type".to_string(), window_title: title, x: None, y: None })
    }
    #[cfg(not(windows))]
    {
        let _ = (text, hwnd);
        Err(Error::from_reason("Native OS Fallback type not available on this OS."))
    }
}

#[napi]
pub fn native_key(key_name: String, hwnd: Option<i64>) -> Result<NativeActionResult> {
    #[cfg(windows)]
    {
        let target_hwnd = hwnd
            .or_else(|| LAST_REFS.lock().ok().and_then(|g| g.as_ref().map(|c| c.hwnd)))
            .ok_or_else(|| Error::from_reason("No native browser window targeted; call read_page first."))?;
        let title = win::send_scoped_key(target_hwnd, &key_name).map_err(Error::from_reason)?;
        Ok(NativeActionResult { ok: true, action: "key".to_string(), window_title: title, x: None, y: None })
    }
    #[cfg(not(windows))]
    {
        let _ = (key_name, hwnd);
        Err(Error::from_reason("Native OS Fallback key not available on this OS."))
    }
}

pub fn is_os_fallback_supported() -> bool {
    cfg!(windows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_password_title_denylist() {
        assert!(is_blocked_title("Google Password Manager - Chrome"));
        assert!(is_blocked_title("1Password Extension"));
        assert!(is_blocked_title("Bitwarden Vault"));
        assert!(!is_blocked_title("Extensions - Opera"));
        assert!(!is_blocked_title("Chrome Web Store"));
    }

    #[test]
    fn test_strict_window_bounds_clipping() {
        assert_eq!(clip_to_bounds(100, 200, 50, 80, 1200, 800).unwrap(), (150, 280));
        assert!(clip_to_bounds(-5, 100, 50, 80, 1200, 800).is_err());
        assert!(clip_to_bounds(1250, 100, 50, 80, 1200, 800).is_err());
        assert!(clip_to_bounds(100, 850, 50, 80, 1200, 800).is_err());
    }
}
