"""Shared helpers for reading nav.json the way the viewer does.

Used by the wayfinding stages (pois, anchors). Kept separate from
geometry.py, which *writes* the grid, so these stages never import the heavy
reconstruction dependencies.

Grid convention (see geometry.build_costmap / web/src/artifacts.ts):
    cell (cx, cy) covers world [ox + cx*cell, ox + (cx+1)*cell) x [oy + cy*cell, ...)
    values: 0 free, 1 obstacle, 2 unknown
"""
from __future__ import annotations

import base64
import io
import json
from collections import deque
from dataclasses import dataclass
from pathlib import Path

import numpy as np

FREE, OBSTACLE, UNKNOWN = 0, 1, 2
# Same radius the viewer carves around the walked path (web/src/nav.ts).
WALKED_PATH_RADIUS_M = 0.5


def find_nav(target: Path) -> Path:
    """Accept a capture dir (<dir>/nav/nav.json), a web bundle (<dir>/nav.json) or the file."""
    target = Path(target)
    if target.is_file():
        return target
    for cand in (target / "nav" / "nav.json", target / "nav.json", target / "web" / "nav.json"):
        if cand.exists():
            return cand
    raise SystemExit(f"no nav.json under {target} (run `geometry` / `package` first)")


def decode_grid(nav: dict) -> np.ndarray:
    """nav.grid.data_b64 (PNG) -> uint8 array of shape (h, w)."""
    from PIL import Image  # pillow is a pipeline requirement; imported lazily

    g = nav["grid"]
    img = Image.open(io.BytesIO(base64.b64decode(g["data_b64"])))
    arr = np.asarray(img)
    if arr.ndim == 3:
        arr = arr[..., 0]
    return arr.astype(np.uint8)


def encode_grid(grid: np.ndarray) -> str:
    """Inverse of decode_grid (used by tests and synthetic fixtures)."""
    from PIL import Image

    buf = io.BytesIO()
    Image.fromarray(grid.astype(np.uint8)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


@dataclass
class NavGrid:
    nav: dict
    grid: np.ndarray          # walkability after carving the walked path
    cell: float
    origin: tuple[float, float]
    path: Path | None = None

    @property
    def h(self) -> int:
        return int(self.grid.shape[0])

    @property
    def w(self) -> int:
        return int(self.grid.shape[1])

    @classmethod
    def load(cls, target: Path) -> "NavGrid":
        path = find_nav(target)
        nav = json.loads(path.read_text(encoding="utf-8"))
        return cls.from_nav(nav, path)

    @classmethod
    def from_nav(cls, nav: dict, path: Path | None = None) -> "NavGrid":
        grid = decode_grid(nav).copy()
        self = cls(nav=nav, grid=grid, cell=float(nav["cell_m"]),
                   origin=(float(nav["origin"][0]), float(nav["origin"][1])), path=path)
        self._carve_walked_path()
        return self

    def to_cell(self, x: float, y: float) -> tuple[int, int]:
        return (int(np.floor((x - self.origin[0]) / self.cell)),
                int(np.floor((y - self.origin[1]) / self.cell)))

    def to_world(self, cx: int, cy: int) -> tuple[float, float]:
        return (self.origin[0] + (cx + 0.5) * self.cell, self.origin[1] + (cy + 0.5) * self.cell)

    def in_bounds(self, cx: int, cy: int) -> bool:
        return 0 <= cx < self.w and 0 <= cy < self.h

    def is_free(self, cx: int, cy: int) -> bool:
        return self.in_bounds(cx, cy) and self.grid[cy, cx] == FREE

    def _carve_walked_path(self) -> None:
        span = int(np.ceil(WALKED_PATH_RADIUS_M / self.cell))
        for p in self.nav.get("trajectory", []):
            cx, cy = self.to_cell(p[0], p[1])
            for dy in range(-span, span + 1):
                for dx in range(-span, span + 1):
                    if dx * dx + dy * dy > span * span:
                        continue
                    if self.in_bounds(cx + dx, cy + dy):
                        self.grid[cy + dy, cx + dx] = FREE

    def reachable(self) -> np.ndarray:
        """Free cells 8-connected to the walked trajectory (bool mask)."""
        mask = np.zeros_like(self.grid, dtype=bool)
        q: deque[tuple[int, int]] = deque()
        for p in self.nav.get("trajectory", []):
            cx, cy = self.to_cell(p[0], p[1])
            if self.is_free(cx, cy) and not mask[cy, cx]:
                mask[cy, cx] = True
                q.append((cx, cy))
        if not q:  # no trajectory: treat every free cell as reachable
            return self.grid == FREE
        while q:
            cx, cy = q.popleft()
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    nx, ny = cx + dx, cy + dy
                    if (dx or dy) and self.is_free(nx, ny) and not mask[ny, nx]:
                        # no corner cutting, same rule as the web router
                        if dx and dy and not (self.is_free(cx + dx, cy) and self.is_free(cx, cy + dy)):
                            continue
                        mask[ny, nx] = True
                        q.append((nx, ny))
        return mask

    def nearest_cell(self, x: float, y: float, mask: np.ndarray, max_m: float,
                     min_m: float = 0.0) -> tuple[int, int] | None:
        """Closest cell (by world distance) inside `mask` within [min_m, max_m]."""
        cx, cy = self.to_cell(x, y)
        r = int(np.ceil(max_m / self.cell)) + 1
        best, best_d = None, float("inf")
        for yy in range(max(0, cy - r), min(self.h, cy + r + 1)):
            for xx in range(max(0, cx - r), min(self.w, cx + r + 1)):
                if not mask[yy, xx]:
                    continue
                wx, wy = self.to_world(xx, yy)
                d = float(np.hypot(wx - x, wy - y))
                if d < best_d and min_m <= d <= max_m:
                    best, best_d = (xx, yy), d
        return best
