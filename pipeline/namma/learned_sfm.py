"""Learned features for SfM: DISK keypoints + LightGlue matching (both Apache-2.0).

Why: phone walkthroughs of homes are full of white walls, glossy floors and
motion blur. SIFT finds few repeatable corners there, so incremental mapping
breaks the walk into several small models. DISK detects many more stable
points on weak texture and LightGlue matches them with context, which keeps
long indoor loops in one model.

This module only replaces the *feature* half of `sfm.run_sfm`
(`--features disk_lightglue`). Images are imported with pycolmap (one shared
camera, exactly like the SIFT path), learned keypoints and matches are written
into the same COLMAP database, COLMAP's own geometric verification filters the
matches, and the unchanged incremental mapper does the rest.

Pairs
-----
A walkthrough is a sequence, so most overlap is with neighbours. We match:
  * every frame with the next `window` frames (sequential overlap), and
  * every frame with frames at log-spaced offsets beyond the window
    (window*2, window*4, ...) -- cheap long-range candidates that let the
    mapper close loops when the walk returns to a room.
The pair count stays O(n log n) instead of O(n^2).

Runs on CPU (slow) or CUDA (Kaggle T4). Requires `torch` and `kornia`;
imported lazily so the rest of the pipeline never needs them.
"""
from __future__ import annotations

import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import numpy as np

DEFAULT_MAX_KEYPOINTS = 4096
DEFAULT_WINDOW = 10
DEFAULT_RESIZE = 1024          # longest image side fed to DISK
MIN_MATCHES_TO_KEEP = 15


class Progress:
    """One line every `every` items or `seconds`, with rate and ETA (batch logs, not a bar)."""

    def __init__(self, label: str, total: int, every: int, seconds: float = 60.0):
        self.label, self.total, self.every, self.seconds = label, total, max(1, every), seconds
        self.t0 = self.last = time.time()

    def tick(self, done: int) -> None:
        now = time.time()
        if done != self.total and done % self.every and now - self.last < self.seconds:
            return
        self.last = now
        rate = (now - self.t0) / max(done, 1)
        print(f"[sfm][{self.label}] {done}/{self.total} ({100 * done / max(self.total, 1):.0f}%), "
              f"{rate:.2f} s each, ETA {(self.total - done) * rate / 60:.1f} min", flush=True)


@dataclass
class LearnedReport:
    features: str = "disk_lightglue"
    device: str = ""
    images: int = 0
    pairs: int = 0
    pairs_with_matches: int = 0
    mean_keypoints: float = 0.0
    mean_matches: float = 0.0
    extract_seconds: float = 0.0
    match_seconds: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def candidate_pairs(n: int, window: int = DEFAULT_WINDOW, long_range: bool = True) -> list[tuple[int, int]]:
    """Sequential window + log-spaced long-range offsets, i < j, no duplicates."""
    pairs: set[tuple[int, int]] = set()
    for i in range(n):
        for d in range(1, window + 1):
            if i + d < n:
                pairs.add((i, i + d))
        if long_range:
            d = max(2, window) * 2
            while i + d < n:
                pairs.add((i, i + d))
                d *= 2
    return sorted(pairs)


def to_colmap_keypoints(kp_xy: np.ndarray, scale: float) -> np.ndarray:
    """Kornia pixel centres are integers; COLMAP puts the first pixel centre at 0.5.

    `scale` maps the resized image back to the original resolution.
    """
    return ((kp_xy.astype(np.float64) + 0.5) * scale).astype(np.float32)


def _open_db(path: Path):
    import pycolmap
    if hasattr(pycolmap.Database, "open"):
        return pycolmap.Database.open(str(path))
    return pycolmap.Database(str(path))  # pycolmap 3.x


def _import_images(database: Path, image_dir: Path) -> str:
    import pycolmap
    try:
        pycolmap.import_images(str(database), str(image_dir), camera_mode=pycolmap.CameraMode.SINGLE)
        return "import_images camera_mode=SINGLE"
    except (TypeError, AttributeError, ValueError):
        pycolmap.import_images(str(database), str(image_dir), camera_mode="SINGLE")
        return "import_images camera_mode='SINGLE'"


def _load_models(device: str):
    import kornia.feature as KF
    import torch

    disk = KF.DISK.from_pretrained("depth").to(device).eval()
    lg = KF.LightGlueMatcher("disk").to(device).eval()
    return torch, KF, disk, lg


def _read_rgb(path: Path, max_side: int):
    import cv2

    bgr = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if bgr is None:
        raise SystemExit(f"cannot read {path}")
    h, w = bgr.shape[:2]
    s = min(1.0, max_side / max(h, w))
    if s < 1.0:
        bgr = cv2.resize(bgr, (round(w * s), round(h * s)), interpolation=cv2.INTER_AREA)
    rgb = bgr[:, :, ::-1].astype(np.float32) / 255.0
    return rgb, 1.0 / s


def extract_and_match(
    database: Path,
    image_dir: Path,
    *,
    max_keypoints: int = DEFAULT_MAX_KEYPOINTS,
    window: int = DEFAULT_WINDOW,
    max_side: int = DEFAULT_RESIZE,
    device: str | None = None,
) -> LearnedReport:
    """Fill `database` with images, DISK keypoints, verified LightGlue matches."""
    import pycolmap

    database, image_dir = Path(database), Path(image_dir)
    if database.exists():
        database.unlink()  # never mix SIFT and learned keypoints in one database
    _open_db(database).close()  # create the schema; import_images needs the file
    import_strategy = _import_images(database, image_dir)

    torch, KF, disk, lg = _load_models(device or ("cuda" if _cuda() else "cpu"))
    dev = next(disk.parameters()).device
    report = LearnedReport(device=str(dev))

    db = _open_db(database)
    images = sorted(db.read_all_images(), key=lambda im: im.name)
    report.images = len(images)

    # 1. features
    t0 = time.time()
    feats: list[dict[str, Any]] = []
    print(f"[sfm][disk] extracting up to {max_keypoints} keypoints from {len(images)} images on {dev}",
          flush=True)
    prog = Progress("disk", len(images), every=25)
    with torch.inference_mode():
        for n_done, im in enumerate(images, 1):
            rgb, scale = _read_rgb(image_dir / im.name, max_side)
            t = torch.from_numpy(rgb).permute(2, 0, 1)[None].to(dev)
            f = disk(t, n=max_keypoints, window_size=5, score_threshold=0.0, pad_if_not_divisible=True)[0]
            kp = f.keypoints
            feats.append({
                "kp": kp,
                "desc": f.descriptors,
                "lafs": KF.laf_from_center_scale_ori(kp[None], torch.ones(1, len(kp), 1, 1, device=dev)),
                "hw": tuple(t.shape[-2:]),
            })
            db.write_keypoints(im.image_id, to_colmap_keypoints(kp.cpu().numpy(), scale))
            prog.tick(n_done)
    report.extract_seconds = round(time.time() - t0, 1)
    report.mean_keypoints = round(float(np.mean([len(f["kp"]) for f in feats])) if feats else 0.0, 1)

    # 2. matches over candidate pairs
    t0 = time.time()
    pairs = candidate_pairs(len(images), window)
    report.pairs = len(pairs)
    counts = []
    pair_lines = []
    print(f"[sfm][lightglue] matching {len(pairs)} image pairs on {dev}", flush=True)
    prog = Progress("lightglue", len(pairs), every=250)
    with torch.inference_mode():
        for n_done, (i, j) in enumerate(pairs, 1):
            if n_done > 1:
                prog.tick(n_done - 1)
            a, b = feats[i], feats[j]
            if not len(a["kp"]) or not len(b["kp"]):
                continue
            _, idxs = lg(a["desc"], b["desc"], a["lafs"], b["lafs"], hw1=a["hw"], hw2=b["hw"])
            m = idxs.cpu().numpy().astype(np.uint32)
            if len(m) < MIN_MATCHES_TO_KEEP:
                continue
            db.write_matches(images[i].image_id, images[j].image_id, m)
            pair_lines.append(f"{images[i].name} {images[j].name}")
            counts.append(len(m))
    prog.tick(len(pairs))
    report.pairs_with_matches = len(counts)
    report.mean_matches = round(float(np.mean(counts)) if counts else 0.0, 1)
    db.close()

    # 3. COLMAP geometric verification on exactly the pairs we matched
    pairs_path = database.parent / "pairs_learned.txt"
    pairs_path.write_text("\n".join(pair_lines) + "\n", encoding="utf-8")
    pycolmap.verify_matches(str(database), str(pairs_path))
    report.match_seconds = round(time.time() - t0, 1)
    print(f"[sfm][disk+lightglue] {report.images} images on {report.device}, "
          f"{report.mean_keypoints:.0f} kp/img, {report.pairs_with_matches}/{report.pairs} pairs matched "
          f"({report.mean_matches:.0f} matches avg) [{import_strategy}]")
    return report


def _cuda() -> bool:
    try:
        import torch
        return bool(torch.cuda.is_available())
    except ImportError:
        return False
