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
    floor_m: float = -0.3
    margin_m: float = 0.5


@dataclass
class CleanStats:
    needles: int = 0
    floaters: int = 0
    outside: int = 0
    notes: list[str] = field(default_factory=list)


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
    if opts.nav is not None and "align" in opts.nav:
        m = outside_mask(pos, opts.nav, opts.ceiling_m, opts.floor_m, opts.margin_m) & keep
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
