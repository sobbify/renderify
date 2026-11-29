"""Stage -- motion: find the parts of a walkthrough that were taken too fast.

Two independent signals, both optional:

1. Frame sharpness over time (from frames_meta.json, no extra cost).
   A single soft frame is harmless; a *run* of them is a hole in coverage,
   because the frame picker had nothing sharp to choose in that window.
   A run is >= MIN_RUN consecutive kept frames whose rank_blur is below
   SOFT_RATIO x the capture's median.

2. Gyroscope log (CSV exported by any sensor-logger app), if supplied.
   Columns: a time column (s or ms) and three rate columns (rad/s or deg/s,
   detected from the header or from magnitude). Turning faster than
   MAX_TURN_RATE smears every frame regardless of shutter speed, so we report
   the share of time above it and the worst spans, with video timestamps the
   operator can look up.

Output: <capture>/motion_qa.json (picked up by `qa` as extra checks).
"""
from __future__ import annotations

import csv
import json
import math
import time
from pathlib import Path
from typing import Any

import numpy as np

SOFT_RATIO = 0.45
MIN_RUN = 3
MAX_TURN_RATE = 1.4  # rad/s (~80 deg/s); the SOP asks for slow pans


def soft_runs(frames: list[dict[str, Any]], ratio: float = SOFT_RATIO, min_run: int = MIN_RUN) -> list[dict[str, Any]]:
    if not frames:
        return []
    scores = np.asarray([float(f.get("rank_blur", 0.0)) for f in frames])
    med = float(np.median(scores))
    if med <= 0:
        return []
    soft = scores < ratio * med
    runs, start = [], None
    for i, s in enumerate(list(soft) + [False]):
        if s and start is None:
            start = i
        elif not s and start is not None:
            if i - start >= min_run:
                seg = frames[start:i]
                runs.append({
                    "first_frame": seg[0].get("name"),
                    "last_frame": seg[-1].get("name"),
                    "frames": i - start,
                    "t_start_s": float(seg[0].get("time_s", 0.0)),
                    "t_end_s": float(seg[-1].get("time_s", 0.0)),
                    "min_ratio": round(float(scores[start:i].min() / med), 3),
                })
            start = None
    return runs


def read_gyro_csv(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """Return (t seconds, |omega| rad/s)."""
    with open(path, newline="", encoding="utf-8-sig") as f:
        rows = list(csv.reader(f))
    if len(rows) < 3:
        raise ValueError("gyro CSV has fewer than two samples")
    header = [h.strip().lower() for h in rows[0]]

    def col(*names: str) -> int | None:
        for n in names:
            for i, h in enumerate(header):
                if h == n or h.startswith(n + " ") or h.startswith(n + "(") or h.startswith(n + "_"):
                    return i
        return None

    ti = col("time", "timestamp", "t", "seconds_elapsed", "elapsed")
    xi, yi, zi = col("x", "gx", "rotationratex"), col("y", "gy", "rotationratey"), col("z", "gz", "rotationratez")
    if None in (ti, xi, yi, zi):
        # fall back to the first four numeric columns
        ti, xi, yi, zi = 0, 1, 2, 3
    data = []
    for r in rows[1:]:
        try:
            data.append([float(r[ti]), float(r[xi]), float(r[yi]), float(r[zi])])
        except (ValueError, IndexError):
            continue
    arr = np.asarray(data, dtype=np.float64)
    if len(arr) < 2:
        raise ValueError("gyro CSV has no numeric samples")
    t = arr[:, 0] - arr[0, 0]
    if np.median(np.diff(t)) > 2.0:  # milliseconds (or ns -> very large)
        t = t / (1e9 if np.median(np.diff(t)) > 1e5 else 1e3)
    w = np.linalg.norm(arr[:, 1:4], axis=1)
    hdr = " ".join(header)
    if "deg" in hdr or np.percentile(w, 95) > 6:  # ~340 deg/s: nobody pans that fast
        w = np.radians(w)
    return t, w


def fast_turn_spans(t: np.ndarray, w: np.ndarray, limit: float = MAX_TURN_RATE,
                    merge_gap_s: float = 0.3, min_len_s: float = 0.15) -> list[dict[str, float]]:
    over = w > limit
    spans: list[list[float]] = []
    i = 0
    while i < len(t):
        if over[i]:
            j = i
            while j + 1 < len(t) and over[j + 1]:
                j += 1
            s, e = float(t[i]), float(t[j])
            if spans and s - spans[-1][1] <= merge_gap_s:
                spans[-1][1] = e
                spans[-1][2] = max(spans[-1][2], float(w[i:j + 1].max()))
            else:
                spans.append([s, e, float(w[i:j + 1].max())])
            i = j + 1
        else:
            i += 1
    return [{"t_start_s": round(s, 2), "t_end_s": round(e, 2), "peak_rad_s": round(p, 2)}
            for s, e, p in spans if e - s >= min_len_s]


def time_over(t: np.ndarray, w: np.ndarray, limit: float = MAX_TURN_RATE) -> float:
    if len(t) < 2:
        return 0.0
    dt = np.diff(t)
    over = (w[:-1] > limit) & (dt > 0)
    total = float(dt[dt > 0].sum())
    return float(dt[over].sum() / total) if total > 0 else 0.0


def run_motion(capture_dir: Path, gyro: Path | None = None) -> dict[str, Any]:
    capture_dir = Path(capture_dir)
    report: dict[str, Any] = {"stage": "motion", "time": time.strftime("%Y-%m-%d %H:%M:%S")}

    meta_path = capture_dir / "frames_meta.json"
    if meta_path.exists():
        frames = json.loads(meta_path.read_text(encoding="utf-8")).get("frames", [])
        runs = soft_runs(frames)
        report["sharpness"] = {
            "frames": len(frames),
            "soft_runs": runs,
            "soft_frames": int(sum(r["frames"] for r in runs)),
            "ratio": SOFT_RATIO,
            "min_run": MIN_RUN,
        }
    else:
        report["sharpness"] = None

    if gyro:
        t, w = read_gyro_csv(gyro)
        spans = fast_turn_spans(t, w)
        report["gyro"] = {
            "file": str(gyro),
            "samples": int(len(t)),
            "duration_s": round(float(t[-1]), 2),
            "limit_rad_s": MAX_TURN_RATE,
            "p95_rad_s": round(float(np.percentile(w, 95)), 3),
            "max_rad_s": round(float(w.max()), 3),
            "share_over_limit": round(time_over(t, w), 4),
            "fast_spans": spans[:20],
        }
    else:
        report["gyro"] = None

    out = capture_dir / "motion_qa.json"
    out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    s, g = report["sharpness"], report["gyro"]
    print(f"[motion] soft runs: {len(s['soft_runs']) if s else 'n/a'}, "
          f"fast turns: {len(g['fast_spans']) if g else 'n/a'} -> {out}")
    return report


def qa_checks(report: dict[str, Any]) -> list[tuple[str, str, str, str]]:
    """(name, status, detail, compensation) tuples for qa.py."""
    checks = []
    s = report.get("sharpness")
    if s:
        n = len(s["soft_runs"])
        status = "PASS" if n == 0 else "WARN" if n <= 2 else "FAIL"
        where = ", ".join(f"{r['t_start_s']:.1f}-{r['t_end_s']:.1f}s" for r in s["soft_runs"][:4])
        checks.append(("soft_frame_runs", status,
                       f"{n} run(s) of >= {s['min_run']} soft frames" + (f" at {where}" if where else ""),
                       "re-walk those stretches slower; the splat will be thin there"))
    g = report.get("gyro")
    if g:
        share = g["share_over_limit"]
        status = "PASS" if share < 0.03 else "WARN" if share < 0.10 else "FAIL"
        checks.append(("turn_rate", status,
                       f"{share * 100:.1f}% of the walk above {math.degrees(g['limit_rad_s']):.0f} deg/s "
                       f"(peak {math.degrees(g['max_rad_s']):.0f} deg/s)",
                       "pan slower at corners and doorways; fast spans are listed in motion_qa.json"))
    return checks
