"""Tests for the reconstruction quality options: learned-SfM pairing, lowest-floor
rule, splat clean-up and the depth model switch."""
from __future__ import annotations

import json
import os
from pathlib import Path

import numpy as np
import pytest

from namma import geometry, learned_sfm, splat_clean


# --------------------------------------------------------------- learned SfM

def test_candidate_pairs_window_and_long_range():
    pairs = learned_sfm.candidate_pairs(100, window=5)
    assert len(pairs) == len(set(pairs))
    assert all(i < j for i, j in pairs)
    assert (0, 5) in pairs and (0, 6) not in pairs          # window
    assert (0, 10) in pairs and (0, 20) in pairs and (0, 40) in pairs and (0, 80) in pairs
    assert (99, 100) not in pairs
    # O(n log n), far below exhaustive
    assert len(pairs) < 100 * 99 / 2 / 5


def test_candidate_pairs_small_inputs():
    assert learned_sfm.candidate_pairs(1) == []
    assert learned_sfm.candidate_pairs(3, window=10) == [(0, 1), (0, 2), (1, 2)]
    assert learned_sfm.candidate_pairs(30, window=4, long_range=False) == sorted(
        (i, i + d) for i in range(30) for d in range(1, 5) if i + d < 30)


def test_keypoints_follow_colmap_pixel_convention():
    kp = np.array([[0, 0], [9, 4]], np.float32)
    out = learned_sfm.to_colmap_keypoints(kp, scale=2.0)
    assert out.dtype == np.float32
    assert out.tolist() == [[1.0, 1.0], [19.0, 9.0]]


@pytest.mark.skipif(os.environ.get("NAMMA_SLOW") != "1", reason="slow: set NAMMA_SLOW=1 (needs torch, kornia, pycolmap)")
def test_learned_sfm_end_to_end(tmp_path):  # pragma: no cover - exercised manually / on Kaggle
    pytest.importorskip("kornia")
    pycolmap = pytest.importorskip("pycolmap")
    from namma import sfm
    frames = Path(os.environ["NAMMA_SLOW_FRAMES"])
    cap = tmp_path / "cap"
    (cap / "frames").mkdir(parents=True)
    for p in sorted(frames.glob("*.jpg")):
        (cap / "frames" / p.name).write_bytes(p.read_bytes())
    rep = sfm.run_sfm(cap, features="disk_lightglue", learned_max_keypoints=1024, learned_window=6)
    assert rep.registered_fraction > 0.8, rep.to_dict()
    assert pycolmap


# --------------------------------------------------------------- floor rule

def _room_with_bed(seed=0):
    """Floor at z=0 (sparse), a big dense bed top at z=0.55, cameras at 1.5 m."""
    rng = np.random.default_rng(seed)
    floor = np.c_[rng.uniform(-3, 3, (1500, 2)), rng.normal(0, 0.005, 1500)]
    bed = np.c_[rng.uniform(-1, 1, (4000, 1)), rng.uniform(-1.5, 1.5, (4000, 1)), rng.normal(0.55, 0.005, 4000)]
    wall = np.c_[np.full(800, 3.0), rng.uniform(-3, 3, 800), rng.uniform(0, 2.5, 800)]
    pts = np.vstack([floor, bed, wall])
    cams = np.c_[rng.uniform(-2, 2, (30, 2)), np.full(30, 1.5)]
    return pts, cams, np.array([0.0, 0.0, -1.0])


def test_default_rule_can_pick_the_bed():
    pts, cams, down = _room_with_bed()
    _, origin, scale, info = geometry.align_scene(pts, cams, down, fixed_scale=1.0)
    # documents the failure mode: the dense bed wins on inlier count
    assert origin[2] == pytest.approx(0.55, abs=0.05)


def test_lowest_rule_finds_the_real_floor():
    pts, cams, down = _room_with_bed()
    R, origin, scale, info = geometry.align_scene(pts, cams, down, fixed_scale=1.0, floor_rule="lowest")
    assert origin[2] == pytest.approx(0.0, abs=0.03)
    assert info["cam_height_units"] == pytest.approx(1.5, abs=0.05)
    assert info["rejected_higher_planes"] >= 1
    aligned = (pts - origin) @ R
    assert np.median(np.abs(aligned[:1500, 2])) < 0.02     # floor maps to z=0


def test_horizontal_planes_peels_multiple_surfaces():
    pts, _, down = _room_with_bed()
    planes = geometry.horizontal_planes(pts, down)
    heights = [float(-d / n[2]) for n, d, _ in planes]     # plane z where n points up
    assert any(abs(h) < 0.05 for h in heights)              # floor
    assert any(abs(h - 0.55) < 0.05 for h in heights)       # bed top


# --------------------------------------------------------------- splat clean

def test_needle_mask():
    scale = np.array([[0.01, 0.01, 0.012], [0.001, 0.002, 0.2], [0.05, 0.05, 0.3]])
    assert splat_clean.needle_mask(scale, 10).tolist() == [False, True, False]


def test_floater_mask_flags_isolated_points():
    rng = np.random.default_rng(1)
    cluster = rng.normal(0, 0.2, (2000, 3))
    lonely = np.array([[5.0, 5.0, 5.0], [-6.0, 4.0, 1.0]])
    m = splat_clean.floater_mask(np.vstack([cluster, lonely]), k=8, sigma=3.0)
    assert m[-2:].all()
    assert m[:-2].mean() < 0.02


def _nav_identity():
    return {"origin": [0.0, 0.0], "cell_m": 0.5, "grid": {"w": 10, "h": 10},
            "align": {"R_row_major": np.eye(3).tolist(), "origin": [0, 0, 0], "scale_m_per_unit": 1.0}}


def test_outside_mask_uses_nav_frame():
    pos = np.array([[1, 1, 1], [1, 1, 3.2], [1, 1, -0.5], [9, 1, 1], [2.4, 4.9, 2.0]], float)
    drop = splat_clean.outside_mask(pos, _nav_identity(), ceiling_m=2.6, floor_m=-0.3, margin_m=0.5)
    assert drop.tolist() == [False, True, True, True, False]


def test_cleanup_counts_add_up():
    rng = np.random.default_rng(2)
    pos = np.vstack([rng.uniform(0.5, 4.5, (500, 3)) * [1, 1, 0.5], [[2, 2, 9.0]], [[40, 40, 1.0]]])
    scale = np.full((len(pos), 3), 0.02)
    scale[0] = [0.001, 0.001, 0.5]                  # a needle
    keep, st = splat_clean.cleanup(pos, scale, splat_clean.CleanOptions(
        needle_ratio=10, floater_sigma=4, nav=_nav_identity(), ceiling_m=2.6))
    assert st.outside == 2 and st.needles == 1
    assert keep.sum() == len(pos) - st.outside - st.needles - st.floaters


def test_convert_splat_applies_cleanup(tmp_path):
    from namma import splat_convert
    n = 300
    rng = np.random.default_rng(3)
    names = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity",
             "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"]
    arr = np.zeros(n, dtype=[(k, "<f4") for k in names])
    arr["x"], arr["y"], arr["z"] = rng.uniform(0.5, 4.5, n), rng.uniform(0.5, 4.5, n), rng.uniform(0.1, 2, n)
    arr["opacity"] = 3.0
    arr["scale_0"] = arr["scale_1"] = arr["scale_2"] = np.log(0.02)
    arr["rot_0"] = 1.0
    arr["scale_2"][:5] = np.log(0.5)                 # 5 needles
    arr["z"][5:8] = 6.0                              # 3 above the ceiling
    header = "ply\nformat binary_little_endian 1.0\nelement vertex %d\n" % n
    header += "".join(f"property float {k}\n" for k in names) + "end_header\n"
    ply = tmp_path / "g.ply"
    ply.write_bytes(header.encode() + arr.tobytes())
    rep = splat_convert.convert_splat(ply, tmp_path / "out" / "s.splat", clean=splat_clean.CleanOptions(
        needle_ratio=10, nav=_nav_identity(), ceiling_m=2.6))
    assert rep.dropped_needles == 5 and rep.dropped_outside == 3
    assert rep.gaussians_out == n - 8
    assert (tmp_path / "out" / "s.splat").stat().st_size == (n - 8) * 32
    saved = json.loads((tmp_path / "out" / "splat_convert_report.json").read_text())
    assert saved["dropped_needles"] == 5


# --------------------------------------------------------------- depth model

def test_depth_model_table_and_licences():
    from namma import depth
    assert set(depth.DEPTH_MODELS) == {"small", "base", "large"}
    assert depth.DEPTH_MODEL_LICENSE["small"] == "Apache-2.0"
    assert "Small" in depth.DEPTH_MODELS["small"]
