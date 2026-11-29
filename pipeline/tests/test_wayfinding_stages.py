"""Tests for the wayfinding stages: navgrid, pois, anchors, motion (+ qa/package hooks)."""
from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pytest

from namma import anchors, motion, pois
from namma.navgrid import FREE, OBSTACLE, UNKNOWN, NavGrid, encode_grid


def make_nav(tmp: Path, as_bundle: bool = True) -> Path:
    """8 x 6 m flat, 0.25 m cells: a wall at x=4 with a door, and a sealed closet (unreachable)."""
    cell, w, h = 0.25, 32, 24
    g = np.full((h, w), FREE, np.uint8)
    g[0, :] = g[-1, :] = OBSTACLE
    g[:, 0] = g[:, -1] = OBSTACLE
    g[:, 16] = OBSTACLE
    g[10:14, 16] = FREE                      # door at y in [2.5, 3.5)
    g[18:23, 24:31] = OBSTACLE               # closet walls...
    g[19:22, 25:30] = FREE                   # ...enclosing free floor nobody can reach
    g[1:4, 1:4] = UNKNOWN
    traj = [[0.5 + 0.25 * i, 3.0, 1.5] for i in range(26)]  # walk east through the door
    nav = {"version": 1, "units": "meters", "cell_m": cell, "origin": [0.0, 0.0],
           "grid": {"w": w, "h": h, "encoding": "png", "legend": {}, "data_b64": encode_grid(g)},
           "outline": [], "trajectory": traj}
    d = tmp / ("bundle" if as_bundle else "capture")
    path = d / "nav.json" if as_bundle else d / "nav" / "nav.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(nav))
    return d


# ------------------------------------------------------------------ navgrid

def test_navgrid_roundtrip_and_reachability(tmp_path):
    ng = NavGrid.load(make_nav(tmp_path))
    assert (ng.w, ng.h) == (32, 24)
    assert ng.to_cell(1.1, 0.3) == (4, 1)
    assert ng.to_world(4, 1) == pytest.approx((1.125, 0.375))
    reach = ng.reachable()
    assert reach[12, 20]                       # east of the door
    assert not reach[20, 27]                   # sealed closet
    assert not reach[5, 16]                    # wall


def test_navgrid_carves_the_walked_path(tmp_path):
    d = make_nav(tmp_path)
    nav = json.loads((d / "nav.json").read_text())
    nav["trajectory"] = [[0.6, 0.6, 1.5]]      # inside the unknown patch
    ng = NavGrid.from_nav(nav)
    assert ng.grid[2, 2] == FREE


def test_find_nav_accepts_all_layouts(tmp_path):
    from namma.navgrid import find_nav
    b = make_nav(tmp_path / "b")
    c = make_nav(tmp_path / "c", as_bundle=False)
    assert find_nav(b).name == "nav.json"
    assert find_nav(c).parent.name == "nav"
    with pytest.raises(SystemExit):
        find_nav(tmp_path / "missing")


# --------------------------------------------------------------------- pois

def test_pois_validate_and_standpoints(tmp_path):
    ng = NavGrid.load(make_nav(tmp_path))
    entries = [
        {"name": "Desk", "category": "Furniture", "position": [2, 4.5], "aliases": ["table"]},
        {"name": "Desk", "position": [6, 1]},                         # duplicate name
        {"name": "Closet box", "position": [6.75, 5.0]},              # unreachable
        {"name": "Start", "frame": 0},
        {"name": "Ahead", "frame": 4, "ahead_m": 1.0},
        {"name": "Fancy", "category": "spaceship", "position": [1.5, 1.5]},
        {"name": "", "position": [1, 1]},                             # error: no name
        {"name": "Nowhere"},                                          # error: no position
        {"name": "Outside", "position": [50, 50]},
    ]
    out, report = pois.validate(entries, ng)
    names = [p["name"] for p in out]
    assert names.count("Desk") == 2
    assert [p["id"] for p in out[:2]] == ["desk", "desk-2"]
    assert out[0]["category"] == "furniture" and out[0]["aliases"] == ["table"]
    # standpoint is reachable and set back from the point
    reach = ng.reachable()
    for p in out:
        if "view" in p:
            cx, cy = ng.to_cell(*p["view"]["at"])
            assert reach[cy, cx]
    assert out[0]["approach_m"] >= pois.STANDPOINT_MIN_M - 1e-6
    start = next(p for p in out if p["name"] == "Start")
    assert start["position"] == [0.5, 3.0]
    ahead = next(p for p in out if p["name"] == "Ahead")
    assert ahead["position"][0] == pytest.approx(2.5)
    fancy = next(p for p in out if p["name"] == "Fancy")
    assert fancy["category"] == "other"
    assert any("unknown category" in w for w in report["warnings"])
    assert any("same name" in w for w in report["warnings"])
    assert any("outside the scanned grid" in w for w in report["warnings"])
    # the closet interior is sealed, so its standpoint must be outside it
    box = next(p for p in out if p["name"] == "Closet box")
    bx, by_ = ng.to_cell(*box["view"]["at"])
    assert reach[by_, bx]
    assert len(report["errors"]) == 2


def test_pois_csv_and_run_in_bundle(tmp_path):
    d = make_nav(tmp_path)
    seed = tmp_path / "seed.csv"
    seed.write_text("name,category,x,y,room,aliases\nFridge,appliance,6,2,Kitchen,icebox|refrigerator\n"
                    "Sofa,furniture,2,1,,\n", encoding="utf-8")
    report = pois.run_pois(d, seed)
    assert report["pois_out"] == 2
    doc = json.loads((d / "pois.json").read_text())
    assert doc["pois"][0]["aliases"] == ["icebox", "refrigerator"]
    assert doc["pois"][0]["room"] == "Kitchen"
    assert (d / "pois_report.json").exists()


def test_pois_run_in_capture_dir_and_viewer_export(tmp_path):
    d = make_nav(tmp_path, as_bundle=False)
    seed = tmp_path / "export.json"
    # the viewer's EXPORT JSON shape, including fields the pipeline ignores
    seed.write_text(json.dumps({"version": 1, "capture": "x", "pois": [
        {"id": "local-lamp", "name": "Lamp", "category": "fixture", "aliases": [], "description": "",
         "room": "", "position": [1.0, 2.0], "height": 1.6, "view": {"at": [1.5, 3.0], "heading": 1.0}}]}))
    pois.run_pois(d, seed)
    doc = json.loads((d / "pois" / "pois.json").read_text())
    p = doc["pois"][0]
    assert p["id"] == "local-lamp"
    assert p["view"] == {"at": [1.5, 3.0], "heading": 1.0}
    assert p["height"] == 1.6


# ------------------------------------------------------------------ anchors

def test_auto_anchors_follow_the_walk(tmp_path):
    ng = NavGrid.load(make_nav(tmp_path))
    out = anchors.auto_anchors(ng, 3)
    assert [a["id"] for a in out] == ["a1", "a2", "a3"]
    xs = [a["position"][0] for a in out]
    assert xs == sorted(xs)
    for a in out:
        assert a["position"][1] == pytest.approx(3.0)
        assert a["heading"] == pytest.approx(0.0, abs=1e-6)       # walking +x
    assert anchors.auto_anchors(ng, 0) == []


def test_anchor_validation_and_files(tmp_path):
    d = make_nav(tmp_path)
    seed = tmp_path / "anchors.json"
    seed.write_text(json.dumps({"anchors": [
        {"id": "door", "label": "By the door", "position": [3.5, 3.0], "heading_deg": 0},
        {"id": "near", "position": [3.9, 3.0], "heading_deg": 180},         # too close to door
        {"id": "box", "position": [6.75, 5.0], "heading": 0},                # unreachable
        {"id": "junk", "position": "x", "heading": 0},                       # dropped
    ]}))
    report = anchors.run_anchors(d, seed=seed, base_url="https://example.org/viewer/")
    doc = json.loads((d / "anchors.json").read_text())
    ids = [a["id"] for a in doc["anchors"]]
    assert ids == ["door", "near", "box"]
    assert doc["anchors"][1]["heading"] == pytest.approx(math.pi, abs=1e-3)
    assert doc["anchors"][0]["payload"] == "https://example.org/viewer/?capture=bundle&anchor=door"
    assert any("close" in w for w in report["warnings"])
    assert any("not reachable" in w for w in report["warnings"])
    assert any("dropped" in w for w in report["warnings"])
    sheet = (d / "anchors.html").read_text()
    assert "By the door" in sheet


def test_payload_and_facing():
    assert anchors.payload_for("home", "a1", None) == "ag:home:a1"
    assert anchors.payload_for("home", "a1", "https://h.io/?x=1") == "https://h.io/?x=1&capture=home&anchor=a1"
    assert anchors.facing_label(0) == "+X"
    assert anchors.facing_label(math.pi / 2) == "+Y"
    assert anchors.facing_label(-math.pi / 2) == "-Y"


# ------------------------------------------------------------------- motion

def _frames(scores):
    return [{"name": f"{i:05d}.jpg", "time_s": i * 0.2, "rank_blur": s} for i, s in enumerate(scores)]


def test_soft_runs_need_a_streak():
    scores = [200] * 10 + [40, 30, 35, 20] + [200] * 5 + [50] + [210] * 5
    runs = motion.soft_runs(_frames(scores))
    assert len(runs) == 1
    assert runs[0]["frames"] == 4
    assert runs[0]["t_start_s"] == pytest.approx(2.0)
    assert motion.soft_runs([]) == []


def test_gyro_parsing_units_and_spans(tmp_path):
    t = np.arange(0, 10, 0.01)
    w = np.full_like(t, 0.3)
    w[(t > 2) & (t < 2.6)] = 2.5            # one fast pan
    w[(t > 6) & (t < 6.1)] = 2.5            # blip too short to report on its own
    csv_ms = tmp_path / "gyro_ms.csv"
    csv_ms.write_text("timestamp,x,y,z\n" + "\n".join(f"{ti * 1000:.0f},{wi},0,0" for ti, wi in zip(t, w)))
    tt, ww = motion.read_gyro_csv(csv_ms)
    assert tt[-1] == pytest.approx(9.99, abs=0.02)
    spans = motion.fast_turn_spans(tt, ww)
    assert len(spans) == 1 and spans[0]["t_start_s"] == pytest.approx(2.0, abs=0.05)
    assert 0.05 < motion.time_over(tt, ww) < 0.08

    csv_deg = tmp_path / "gyro_deg.csv"
    csv_deg.write_text("time (s),x (deg/s),y (deg/s),z (deg/s)\n" +
                       "\n".join(f"{ti},{math.degrees(wi)},0,0" for ti, wi in zip(t, w)))
    _, wd = motion.read_gyro_csv(csv_deg)
    assert wd.max() == pytest.approx(2.5, rel=1e-3)


def test_run_motion_feeds_qa(tmp_path):
    from namma import qa
    cap = tmp_path / "cap"
    cap.mkdir()
    scores = [200] * 20 + [20] * 5 + [200] * 20
    (cap / "frames_meta.json").write_text(json.dumps({
        "stride": 6, "frames": _frames(scores),
        "stats": {"rank_blur_p10": 150, "frames_kept": len(scores)}}))
    gyro = tmp_path / "g.csv"
    gyro.write_text("t,x,y,z\n" + "\n".join(f"{i / 100},{2.0 if 300 < i < 400 else 0.2},0,0" for i in range(1000)))
    report = motion.run_motion(cap, gyro=gyro)
    assert len(report["sharpness"]["soft_runs"]) == 1
    assert report["gyro"]["fast_spans"]
    checks = {c.name: c for c in qa.run_qa(cap)}
    assert checks["soft_frame_runs"].status == "WARN"
    assert checks["turn_rate"].status in ("WARN", "FAIL")


# ------------------------------------------------------------------ package

def test_package_ships_wayfinding_files(tmp_path):
    from namma import package
    cap = make_nav(tmp_path, as_bundle=False)
    # minimal sparse cloud + align so package can run
    nav = json.loads((cap / "nav" / "nav.json").read_text())
    nav["align"] = {"R_row_major": np.eye(3).tolist(), "origin": [0, 0, 0], "scale_m_per_unit": 1.0}
    (cap / "nav" / "nav.json").write_text(json.dumps(nav))
    (cap / "sfm").mkdir()
    pts = np.array([[1, 1, 0], [2, 2, 1]], dtype="<f4")
    header = ("ply\nformat binary_little_endian 1.0\nelement vertex 2\n"
              "property float x\nproperty float y\nproperty float z\n"
              "property uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n").encode()
    rec = np.zeros(2, dtype=[("x", "<f4"), ("y", "<f4"), ("z", "<f4"), ("r", "u1"), ("g", "u1"), ("b", "u1")])
    rec["x"], rec["y"], rec["z"] = pts[:, 0], pts[:, 1], pts[:, 2]
    (cap / "sfm" / "sparse.ply").write_bytes(header + rec.tobytes())
    seed = tmp_path / "s.json"
    seed.write_text(json.dumps([{"name": "Sofa", "position": [2, 1]}]))
    pois.run_pois(cap, seed)
    anchors.run_anchors(cap, count=2)
    meta = package.run_package(cap)
    assert meta["wayfinding"] == {"pois": 1, "anchors": 2}
    for name in ("pois.json", "anchors.json", "anchors.html"):
        assert (cap / "web" / name).exists()
