"""Gaussian clean-up rules for `splat-convert` -- remove what makes splats look broken.

Three kinds of junk show up in indoor 3DGS trained from phone video:

  needles   long thin gaussians (one axis 10-100x the others). Seen edge-on
            they are invisible; seen from the side they streak across the
            room as bright spikes. Rule: drop if  max_axis / middle_axis > needle_ratio.
  floaters  isolated blobs hanging in mid-air where the optimiser explained a
            reflection or a moving person with geometry. Rule: statistical
            outlier removal on positions -- drop if the mean distance to the k
            nearest neighbours is more than `floater_sigma` standard deviations
            above the scene average.
  outside   gaussians above the ceiling, under the floor or far outside the
            walls (sky boxes, window views, mirror worlds). Rule: transform to
            the nav frame with nav.json's align and keep only
            -0.3 m < z < ceiling_m and within `margin_m` of the nav grid.

All rules are off unless asked for, and each one reports how much it removed.

Ceiling height can be given in metres or found automatically (`auto`): a
captured ceiling is a dense flat layer of points near the top of the room, so
`estimate_ceiling` looks for the highest well-populated height band and puts
the cut a little above it. If no ceiling was captured (the camera never
looked up), there is no such layer and nothing is cut from above -- the safe
failure mode, since cutting too low would delete the real ceiling.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np


@dataclass
class CleanOptions:
    needle_ratio: float = 0.0      # 0 = off; 8-12 is a sensible start
    floater_sigma: float = 0.0     # 0 = off; 2.5-3.5 is a sensible start
    floater_k: int = 16
    nav: dict | None = None        # nav.json (needs "align", "origin", "cell_m", "grid")
    ceiling_m: float = 0.0         # 0 = no ceiling cut
    ceiling_auto: bool = False     # estimate the ceiling from the gaussians themselves
    floor_m: float = -0.3
    margin_m: float = 0.5


@dataclass
class CleanStats:
    needles: int = 0
    floaters: int = 0
    outside: int = 0
    ceiling_m: float = 0.0          # cut actually used (0 = none)
    ceiling_source: str = "off"     # off | given | auto | auto-not-found
    notes: list[str] = field(default_factory=list)


CEILING_MIN_M = 1.9      # nothing lower can be a ceiling
CEILING_MAX_M = 6.0
CEILING_BIN_M = 0.05
CEILING_MARGIN_M = 0.12  # cut this far above the ceiling layer


def estimate_ceiling(z: np.ndarray, margin_m: float = CEILING_MARGIN_M) -> tuple[float | None, dict]:
    """Height (m above the floor) to cut at, or None if no ceiling layer is found.

    `z` are heights in the nav frame (floor = 0). Among 5 cm height bins
    between CEILING_MIN_M and CEILING_MAX_M we look for peaks: bins at least
    3x the median of that range and at least 25 % of the floor's density.
    The highest such peak is the ceiling (with several ceiling heights the
    highest one wins, so no room loses its top). The cut sits `margin_m`
    above the top of that peak.
    """
    z = np.asarray(z, np.float64)
    z = z[np.isfinite(z)]
    info: dict = {"points": int(len(z))}
    if len(z) < 200:
        info["reason"] = "too few points"
        return None, info
    floor_band = int(((z > -0.15) & (z < 0.15)).sum()) / 6.0          # points per 5 cm near the floor
    bins = np.arange(CEILING_MIN_M, CEILING_MAX_M + CEILING_BIN_M, CEILING_BIN_M)
    hist, edges = np.histogram(z, bins=bins)
    if hist.sum() == 0:
        info["reason"] = "nothing above 1.9 m"
        return None, info
    smooth = np.convolve(hist, [0.25, 0.5, 0.25], mode="same")
    base = float(np.median(smooth))
    need = max(3.0 * base, 0.25 * floor_band, 20.0)
    peaks = [i for i in range(len(smooth))
             if smooth[i] >= need
             and smooth[i] >= smooth[max(0, i - 1)] and smooth[i] >= smooth[min(len(smooth) - 1, i + 1)]]
    info.update({"threshold": round(need, 1), "candidates": [round(float(edges[i]), 2) for i in peaks]})
    if not peaks:
        info["reason"] = "no dense flat layer near the top"
        return None, info
    i = peaks[-1]
    # Walk up while the band is still dense, to include a thick or sloped ceiling.
    j = i
    while j + 1 < len(smooth) and smooth[j + 1] >= 0.5 * smooth[i]:
        j += 1
    top = float(edges[j + 1])
    info.update({"layer_m": round(float(edges[i]), 2), "layer_top_m": round(top, 2)})
    return round(top + margin_m, 2), info


def needle_mask(scale: np.ndarray, ratio: float) -> np.ndarray:
    """True for gaussians to DROP: longest axis much longer than the middle one."""
    s = np.sort(np.asarray(scale, np.float64), axis=1)
    return s[:, 2] / np.maximum(s[:, 1], 1e-9) > ratio


def floater_mask(pos: np.ndarray, k: int, sigma: float) -> np.ndarray:
    """True for gaussians to DROP: unusually far from their k nearest neighbours."""
    from scipy.spatial import cKDTree

    n = len(pos)
    if n <= k + 1:
        return np.zeros(n, bool)
    tree = cKDTree(pos)
    d, _ = tree.query(pos, k=k + 1)          # first neighbour is the point itself
    mean_d = d[:, 1:].mean(axis=1)
    mu, sd = float(mean_d.mean()), float(mean_d.std())
    if sd <= 0:
        return np.zeros(n, bool)
    return mean_d > mu + sigma * sd


def to_nav(pos: np.ndarray, align: dict) -> np.ndarray:
    """p_nav_m = scale * (p - origin) @ R  -- same contract as package._apply_align."""
    R = np.asarray(align["R_row_major"], np.float64)
    origin = np.asarray(align["origin"], np.float64)
    return (np.asarray(pos, np.float64) - origin) @ R * float(align["scale_m_per_unit"])


def outside_mask(pos: np.ndarray, nav: dict, ceiling_m: float, floor_m: float, margin_m: float) -> np.ndarray:
    """True for gaussians to DROP: above the ceiling, below the floor, or off the grid."""
    p = to_nav(pos, nav["align"])
    drop = p[:, 2] < floor_m
    if ceiling_m > 0:
        drop |= p[:, 2] > ceiling_m
    ox, oy = float(nav["origin"][0]), float(nav["origin"][1])
    w = int(nav["grid"]["w"]) * float(nav["cell_m"])
    h = int(nav["grid"]["h"]) * float(nav["cell_m"])
    drop |= (p[:, 0] < ox - margin_m) | (p[:, 0] > ox + w + margin_m)
    drop |= (p[:, 1] < oy - margin_m) | (p[:, 1] > oy + h + margin_m)
    return drop


def cleanup(pos: np.ndarray, scale: np.ndarray, opts: CleanOptions) -> tuple[np.ndarray, CleanStats]:
    """Return a KEEP mask after all enabled rules, plus per-rule counts.

    Rules run in order (outside -> needles -> floaters) and each count only
    includes gaussians the earlier rules had not already removed, so the
    numbers add up.
    """
    n = len(pos)
    keep = np.ones(n, bool)
    st = CleanStats()
    ceiling = opts.ceiling_m
    if opts.ceiling_m > 0:
        st.ceiling_source = "given"
    if opts.ceiling_auto:
        if opts.nav is not None and "align" in opts.nav:
            est, info = estimate_ceiling(to_nav(pos, opts.nav["align"])[:, 2])
            if est is None:
                ceiling, st.ceiling_source = 0.0, "auto-not-found"
                st.notes.append(f"ceiling auto: {info.get('reason')}; nothing cut from above")
            else:
                ceiling, st.ceiling_source = est, "auto"
                st.notes.append(f"ceiling auto: layer at {info['layer_m']}-{info['layer_top_m']} m, cutting at {est} m")
        else:
            st.notes.append("ceiling auto skipped: nav.json with an align block is required")
    st.ceiling_m = ceiling if (opts.nav is not None and "align" in opts.nav) else 0.0
    if opts.nav is not None and "align" in opts.nav:
        m = outside_mask(pos, opts.nav, ceiling, opts.floor_m, opts.margin_m) & keep
        st.outside = int(m.sum())
        keep &= ~m
    elif opts.ceiling_m > 0:
        st.notes.append("ceiling cut skipped: nav.json with an align block is required")
    if opts.needle_ratio > 0:
        m = needle_mask(scale, opts.needle_ratio) & keep
        st.needles = int(m.sum())
        keep &= ~m
    if opts.floater_sigma > 0 and keep.any():
        idx = np.flatnonzero(keep)
        m = floater_mask(pos[idx], opts.floater_k, opts.floater_sigma)
        st.floaters = int(m.sum())
        keep[idx[m]] = False
    return keep, st


def estimate_ceiling_for(target) -> float | None:
    """CLI helper: print the ceiling estimate for a bundle, capture or nav-frame cloud.

    Uses web/cloud.ply (written by `package` in the nav frame). For a capture
    whose package step has not run, depth/map.npz is converted with nav.json's
    align first.
    """
    import json
    from pathlib import Path

    from .geometry import load_cloud

    t = Path(target)
    candidates = [t] if t.is_file() else [t / "cloud.ply", t / "web" / "cloud.ply"]
    z = None
    for c in candidates:
        if c.exists():
            xyz, _ = load_cloud(c)
            z = xyz[:, 2]
            src = c
            break
    if z is None and t.is_dir() and (t / "depth" / "map.npz").exists() and (t / "nav" / "nav.json").exists():
        xyz, _ = load_cloud(t / "depth" / "map.npz")
        nav = json.loads((t / "nav" / "nav.json").read_text(encoding="utf-8"))
        z = to_nav(xyz, nav["align"])[:, 2]
        src = t / "depth" / "map.npz"
    if z is None:
        raise SystemExit(f"no cloud.ply or depth/map.npz + nav/nav.json under {t}")
    est, info = estimate_ceiling(z)
    if est is None:
        print(f"[ceiling] {src}: no ceiling layer found ({info.get('reason')}). "
              "Measure it, or leave --ceiling at 0 (no cut).")
    else:
        print(f"[ceiling] {src}: ceiling layer {info['layer_m']}-{info['layer_top_m']} m "
              f"-> use --ceiling {est} (or 'auto')")
    return est
