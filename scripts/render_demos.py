#!/usr/bin/env python3
"""Deterministic 2-pass ffmpeg animated demo GIF renderer for Remora v3.1 README & GitHub Pages.
Outputs 3 crisp, lightweight (<500 kB) 800x480 GIFs in docs/demos/.
"""
import math
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "docs" / "demos"
OUT_DIR.mkdir(parents=True, exist_ok=True)

W, H = 800, 480
FPS = 16
FRAMES = 72  # 4.5s loop

BG = (11, 11, 16)
SURF = (19, 19, 27)
SURF2 = (28, 28, 39)
LINE = (44, 44, 62)
FG = (244, 244, 248)
MUTED = (154, 154, 170)
CRIMSON = (225, 29, 72)
CYAN = (56, 189, 248)
GREEN = (34, 197, 94)
AMBER = (245, 158, 11)

def load_font(size, bold=False):
    candidates = [
        r"C:\Windows\Fonts\segoeuib.ttf" if bold else r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\arialbd.ttf" if bold else r"C:\Windows\Fonts\arial.ttf",
    ]
    for c in candidates:
        if os.path.exists(c):
            return ImageFont.truetype(c, size)
    return ImageFont.load_default()

def load_mono(size):
    for c in [r"C:\Windows\Fonts\consolab.ttf", r"C:\Windows\Fonts\consola.ttf"]:
        if os.path.exists(c):
            return ImageFont.truetype(c, size)
    return ImageFont.load_default()

F_H1 = load_font(20, True)
F_H2 = load_font(15, True)
F_BODY = load_font(13, False)
F_SM = load_font(11, True)
F_MONO = load_mono(12)
F_BIG = load_font(28, True)

def ease(t):
    t = max(0.0, min(1.0, t))
    return 1 - (1 - t) ** 3

def lerp(a, b, t):
    return a + (b - a) * ease(t)

def draw_browser_chrome(d, title, url):
    d.rounded_rectangle([16, 14, W - 16, H - 14], radius=14, fill=SURF, outline=LINE, width=2)
    d.rounded_rectangle([18, 16, W - 18, 52], radius=12, fill=SURF2)
    d.rectangle([18, 40, W - 18, 53], fill=SURF2)
    d.line([(18, 53), (W - 18, 53)], fill=LINE, width=1)
    for idx, col in enumerate([(239, 68, 68), (245, 158, 11), (34, 197, 94)]):
        d.ellipse([32 + idx * 18, 29, 42 + idx * 18, 39], fill=col)
    d.rounded_rectangle([104, 24, 580, 45], radius=7, fill=BG, outline=LINE)
    d.text((116, 28), url, fill=MUTED, font=F_MONO)
    # Remora toolbar icon + ON badge
    d.rounded_rectangle([W - 76, 24, W - 32, 45], radius=6, fill=CRIMSON)
    d.text((W - 68, 27), "R  ON", fill=(255, 255, 255), font=F_SM)

def encode_gif(frame_dir: Path, out_gif: Path):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found on PATH")
    palette = frame_dir / "palette.png"
    subprocess.run(
        [ffmpeg, "-y", "-framerate", str(FPS), "-i", str(frame_dir / "f_%03d.png"),
         "-vf", "palettegen=max_colors=128:stats_mode=diff", str(palette)],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        [ffmpeg, "-y", "-framerate", str(FPS), "-i", str(frame_dir / "f_%03d.png"),
         "-i", str(palette),
         "-lavfi", "paletteuse=dither=bayer:bayer_scale=3",
         str(out_gif)],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )

def render_overlay_lens(frame_dir: Path):
    for f in range(FRAMES):
        img = Image.new("RGB", (W, H), BG)
        d = ImageDraw.Draw(img)
        draw_browser_chrome(d, "Dashboard", "https://app.acme.io/orders")

        # App UI rows
        d.text((40, 72), "Customer Orders", fill=FG, font=F_H1)
        d.rounded_rectangle([610, 68, 754, 100], radius=8, fill=SURF2, outline=LINE)
        d.text((634, 77), "Export CSV", fill=FG, font=F_H2)

        rows = [
            ("Order #4081  |  Alex Morgan", "Shipped", "Reply"),
            ("Order #4082  |  Jordan Lee", "Pending", "Reply"),
            ("Order #4083  |  Sam Patel", "Delivered", "Reply"),
        ]
        for i, (label, st, btn) in enumerate(rows):
            y = 122 + i * 74
            d.rounded_rectangle([40, y, 754, y + 60], radius=10, fill=(22, 22, 32), outline=LINE)
            d.text((58, y + 12), label, fill=FG, font=F_H2)
            d.text((58, y + 34), f"Status: {st}", fill=MUTED, font=F_BODY)
            d.rounded_rectangle([650, y + 14, 738, y + 46], radius=7, fill=SURF2, outline=LINE)
            d.text((674, y + 22), btn, fill=FG, font=F_BODY)

        # Phase 1 (frames 0..34): Crimson Live Overlay gliding & clicking Export CSV + Row 2 Reply
        if f < 36:
            if f < 18:
                cx = int(lerp(240, 682, f / 12.0))
                cy = int(lerp(220, 84, f / 12.0))
                pill_txt = "Remora · Clicking 'Export CSV'"
                if f >= 10:
                    pulse = 3 + int(3 * math.sin((f - 10) * 0.6))
                    d.rounded_rectangle([610 - pulse, 68 - pulse, 754 + pulse, 100 + pulse], radius=10, outline=CRIMSON, width=3)
            else:
                t = (f - 18) / 10.0
                cx = int(lerp(682, 694, t))
                cy = int(lerp(84, 226, t))
                pill_txt = 'Remora · Clicking [18] "Reply" (@ "Order #4082")'
                if f >= 25:
                    pulse = 3 + int(3 * math.sin((f - 25) * 0.6))
                    d.rounded_rectangle([650 - pulse, 210 - pulse, 738 + pulse, 242 + pulse], radius=9, outline=CRIMSON, width=3)
            # Gliding cursor dot
            d.ellipse([cx - 8, cy - 8, cx + 8, cy + 8], fill=CRIMSON, outline=(255, 255, 255), width=2)
            # Bottom-right floating status pill
            d.rounded_rectangle([350, H - 56, W - 32, H - 24], radius=16, fill=(16, 16, 22), outline=CRIMSON, width=2)
            d.ellipse([364, H - 44, 372, H - 36], fill=CRIMSON)
            d.text((380, H - 47), pill_txt, fill=FG, font=F_SM)
        else:
            # Phase 2 (frames 36..71): Target Lens (Alt+Shift+E) hover + ArrowUp widen + Thumbnail chip
            d.rounded_rectangle([180, 62, 620, 88], radius=13, fill=(15, 23, 42), outline=CYAN, width=2)
            d.text((196, 68), "Target Lens (Alt+Shift+E) · Up = parent · Esc = cancel", fill=(224, 242, 254), font=F_SM)
            if f < 50:
                d.rounded_rectangle([646, 206, 742, 246], radius=8, outline=CYAN, width=3)
                d.rounded_rectangle([600, 178, 742, 200], radius=6, fill=(15, 23, 42), outline=CYAN)
                d.text((610, 182), 'button "Reply"', fill=(224, 242, 254), font=F_MONO)
            elif f < 60:
                # Widened to whole row on ArrowUp
                d.rounded_rectangle([36, 192, 758, 260], radius=11, outline=CYAN, width=3)
                d.rounded_rectangle([40, 164, 320, 186], radius=6, fill=(15, 23, 42), outline=CYAN)
                d.text((50, 168), 'article "Order #4082 | Jordan Lee"', fill=(224, 242, 254), font=F_MONO)
            else:
                # Picked element thumbnail chip
                d.rounded_rectangle([40, 356, 754, 434], radius=12, fill=(15, 23, 42), outline=CYAN, width=2)
                d.rounded_rectangle([54, 370, 142, 420], radius=6, fill=(28, 28, 39), outline=CYAN, width=2)
                d.text((64, 388), "THUMB", fill=CYAN, font=F_SM)
                d.text((158, 374), 'Picked [18]: article "Order #4082 | Jordan Lee"', fill=FG, font=F_H2)
                d.text((158, 398), "Sent to Side Panel & MCP ask_user(pick_element) · 0 clicks leaked to page", fill=MUTED, font=F_BODY)

        img.save(frame_dir / f"f_{f:03d}.png")

def render_sidepanel(frame_dir: Path):
    for f in range(FRAMES):
        img = Image.new("RGB", (W, H), BG)
        d = ImageDraw.Draw(img)
        draw_browser_chrome(d, "Pricing", "https://cloud.example.com/billing")

        # Left webpage pane
        d.text((38, 74), "Monthly Cloud Billing", fill=FG, font=F_H1)
        items = [("GPU Cluster", "$312.00"), ("Object Storage", "$48.50"), ("Bandwidth", "$19.20")]
        for i, (k, v) in enumerate(items):
            y = 118 + i * 52
            d.rounded_rectangle([38, y, 444, y + 42], radius=8, fill=(22, 22, 32), outline=LINE)
            d.text((52, y + 12), k, fill=FG, font=F_BODY)
            d.text((360, y + 12), v, fill=CRIMSON if i == 0 else FG, font=F_H2)
        d.rounded_rectangle([38, 300, 444, 366], radius=10, fill=(20, 32, 24), outline=GREEN)
        d.text((54, 314), "0-Token Rust Watcher Active", fill=GREEN, font=F_H2)
        d.text((54, 336), "Checks: 18 · Unchanged: 18 · Saved ~27,000 tokens", fill=FG, font=F_BODY)

        # Right Remora Side Panel v2
        px = 468
        d.rounded_rectangle([px, 56, W - 20, H - 18], radius=10, fill=(14, 14, 20), outline=LINE, width=2)
        d.ellipse([px + 14, 70, px + 22, 78], fill=GREEN)
        d.text((px + 28, 66), "Remora v3.1", fill=FG, font=F_H2)
        d.rounded_rectangle([px + 150, 62, px + 264, 84], radius=6, fill=SURF2, outline=LINE)
        d.text((px + 158, 67), "Auto (Claude)", fill=MUTED, font=F_SM)
        d.rounded_rectangle([px + 268, 62, W - 28, 84], radius=6, fill=SURF2, outline=LINE)
        d.text((px + 275, 67), "Pause", fill=FG, font=F_SM)

        # Tabs: Chat | Watchers | Playbook
        d.line([(px, 92), (W - 20, 92)], fill=LINE)
        d.rounded_rectangle([px + 10, 98, px + 106, 120], radius=6, fill=SURF2, outline=LINE)
        d.text((px + 44, 103), "Chat", fill=FG, font=F_SM)
        d.text((px + 132, 103), "Watchers", fill=MUTED, font=F_SM)
        d.text((px + 228, 103), "Playbook", fill=MUTED, font=F_SM)

        # User bubble
        if f >= 6:
            d.rounded_rectangle([px + 54, 134, W - 30, 178], radius=10, fill=(56, 18, 30), outline=CRIMSON)
            d.text((px + 66, 144), "Check billing & flag any", fill=FG, font=F_BODY)
            d.text((px + 66, 160), "spike over $100.", fill=FG, font=F_BODY)

        # Streaming AI answer
        if f >= 16:
            full_lines = [
                "Flagged 1 spike on this tab:",
                "• GPU Cluster: $312.00 (+$212)",
                "• Storage + Bandwidth: normal",
                "Added 0-token watcher on page.",
            ]
            shown = min(len(full_lines), 1 + (f - 16) // 10)
            d.rounded_rectangle([px + 12, 190, W - 30, 214 + shown * 20], radius=10, fill=SURF, outline=LINE)
            d.text((px + 22, 197), "REMORA · LOCAL CLI (NO API KEY)", fill=MUTED, font=F_SM)
            for idx in range(shown):
                d.text((px + 22, 214 + idx * 19), full_lines[idx], fill=FG, font=F_BODY)

        # Live step timeline pills
        steps = [("OK read_page 24ms", 14), ("OK grep 9ms", 26), ("OK watch 0tok", 40)]
        sx = px + 12
        for lbl, start_f in steps:
            if f >= start_f:
                bw = 96 if len(lbl) < 15 else 112
                if sx + bw < W - 24:
                    d.rounded_rectangle([sx, 336, sx + bw, 358], radius=11, fill=SURF2, outline=GREEN)
                    d.text((sx + 7, 341), lbl, fill=(134, 239, 172), font=F_SM)
                    sx += bw + 6

        # Composer row with Target Lens + Mic + Send
        d.rounded_rectangle([px + 12, 372, W - 30, 412], radius=8, fill=SURF2, outline=LINE)
        d.text((px + 22, 384), "Ask Remora or press Mic...", fill=MUTED, font=F_BODY)
        d.rounded_rectangle([px + 12, 420, px + 104, 446], radius=7, fill=SURF2, outline=CYAN)
        d.text((px + 24, 426), "Target Lens", fill=(186, 230, 253), font=F_SM)
        mic_col = CRIMSON if (48 <= f <= 62) else LINE
        d.rounded_rectangle([px + 110, 420, px + 162, 446], radius=7, fill=SURF2, outline=mic_col, width=2 if mic_col == CRIMSON else 1)
        d.text((px + 124, 426), "Mic", fill=FG, font=F_SM)
        d.rounded_rectangle([W - 92, 420, W - 30, 446], radius=7, fill=CRIMSON)
        d.text((W - 76, 426), "Send", fill=(255, 255, 255), font=F_SM)

        img.save(frame_dir / f"f_{f:03d}.png")

def render_benchmarks(frame_dir: Path):
    for f in range(FRAMES):
        img = Image.new("RGB", (W, H), BG)
        d = ImageDraw.Draw(img)
        d.rounded_rectangle([16, 14, W - 16, H - 14], radius=14, fill=SURF, outline=LINE, width=2)
        d.text((36, 30), "Remora v3.1: Verified Benchmarks & 7/7 Hard-DOM E2E", fill=FG, font=F_H1)
        d.text((36, 56), "Measured locally via node bench/hard-dom-e2e.mjs + bench/hard-suite.mjs", fill=MUTED, font=F_BODY)

        prog = ease(min(1.0, f / 24.0))
        bars = [
            ("Remora v3 nano (2 tools)", 234, 5800, CRIMSON, "234 tok/turn (-93%)"),
            ("Provenance (2 tools)", 550, 5800, (100, 116, 139), "~550 tok/turn"),
            ("Remora v3 core (13 tools)", 1526, 5800, (244, 63, 94), "1,526 tok/turn (-57%)"),
            ("Typical 50-tool harness", 5800, 5800, (71, 85, 105), "~5,800 tok/turn"),
        ]
        for i, (lbl, val, mx, col, note) in enumerate(bars):
            y = 92 + i * 42
            d.text((36, y + 6), lbl, fill=FG, font=F_BODY)
            bx, bw = 248, 360
            d.rounded_rectangle([bx, y, bx + bw, y + 26], radius=7, fill=SURF2)
            cur_w = max(12, int((val / mx) * bw * prog))
            d.rounded_rectangle([bx, y, bx + cur_w, y + 26], radius=7, fill=col)
            d.text((bx + cur_w + 10, y + 6), note, fill=FG, font=F_SM)

        # Bottom live 7/7 Hard-DOM E2E checkboard
        d.line([(36, 274), (W - 36, 274)], fill=LINE)
        d.text((36, 286), "Live Multi-Origin Hard-DOM Browser Suite (Opera GX, 6.9s total)", fill=FG, font=F_H2)
        checks = [
            "1. 3-level Nested Shadow DOM (844ms)",
            "2. True Cross-Origin Iframe (753ms)",
            "3. Rust 12ms Canvas Grid + RGB (339ms)",
            "4. Drag Reorder + Modal Isolation (1.8s)",
            "5. 500-Row Virtual List 1-Call (2.5s)",
            "6. Row Context + Grep + Ad Fold (253ms)",
            "7. W3C WebMCP + Passive Check (385ms)",
        ]
        for i, c in enumerate(checks):
            col_i = i % 2
            row_i = i // 2
            x = 36 + col_i * 368
            y = 316 + row_i * 36
            lit = f >= 18 + i * 5
            d.rounded_rectangle([x, y, x + 354, y + 28], radius=7, fill=(18, 32, 24) if lit else SURF2, outline=GREEN if lit else LINE)
            d.text((x + 10, y + 7), ("PASS  " if lit else "....  ") + c, fill=(134, 239, 172) if lit else MUTED, font=F_SM)

        img.save(frame_dir / f"f_{f:03d}.png")

def main():
    jobs = [
        ("demo-overlay-lens.gif", render_overlay_lens),
        ("demo-sidepanel.gif", render_sidepanel),
        ("demo-benchmarks.gif", render_benchmarks),
    ]
    for name, fn in jobs:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td)
            fn(p)
            out = OUT_DIR / name
            encode_gif(p, out)
            print(f"rendered {out.relative_to(ROOT)} ({out.stat().st_size / 1024:.1f} kB)")

if __name__ == "__main__":
    main()
