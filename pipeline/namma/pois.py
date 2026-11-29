"""Stage -- pois: turn a hand-written list of places into a checked pois.json.

Input (any of):
    seed.json   {"pois": [...]} or a bare list -- also the viewer's EXPORT JSON
    seed.csv    header: name,category,x,y[,room][,aliases][,description][,height]
                aliases are separated by "|"

Each entry needs a name and a location, given as either
    "position": [x, y]                 nav metres (read off the minimap / viewer)
    "frame": <trajectory index>        stand where the camera was at that frame,
    "ahead_m": 1.0                     ...optionally this far along the walk direction

Output:
    capture dir   -> <capture>/pois/pois.json + pois_report.json  (package copies it)
    web bundle    -> <bundle>/pois.json + pois_report.json        (in place)

Checks (warnings never block; errors drop the entry):
    * name and position present and finite                       (error)
    * inside the nav grid                                        (warning)
    * a reachable standing spot within STANDPOINT_MAX_M          (warning)
      -- written to view.at so "Jump" and "Navigate" are deterministic
    * known category                                             (warning -> "other")
    * duplicate ids get a suffix, duplicate names are flagged    (warning)
"""
from __future__ import annotations

import csv
import json
import math
import re
import time
import unicodedata
from pathlib import Path
from typing import Any

from .navgrid import NavGrid

CATEGORIES = ("room", "furniture", "appliance", "storage", "fixture", "exit", "service", "other")
STANDPOINT_MAX_M = 2.5
# Stand back a little so "Jump" frames the point instead of landing on it.
STANDPOINT_MIN_M = 0.7
DEFAULT_HEIGHT_M = 1.2


def slugify(text: str) -> str:
    t = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii").lower()
    return re.sub(r"[^a-z0-9]+", "-", t).strip("-")[:48] or "poi"


def read_seed(path: Path) -> list[dict[str, Any]]:
    path = Path(path)
    if path.suffix.lower() == ".csv":
        rows: list[dict[str, Any]] = []
        with open(path, newline="", encoding="utf-8-sig") as f:
            for row in csv.DictReader(f):
                row = {k.strip().lower(): (v or "").strip() for k, v in row.items() if k}
                entry: dict[str, Any] = {"name": row.get("name", ""), "category": row.get("category", "")}
                try:
                    entry["position"] = [float(row["x"]), float(row["y"])]
                except (KeyError, ValueError):
                    pass
                for key in ("room", "description"):
                    if row.get(key):
                        entry[key] = row[key]
                if row.get("aliases"):
                    entry["aliases"] = [a.strip() for a in row["aliases"].split("|") if a.strip()]
                if row.get("height"):
                    entry["height"] = row["height"]
                rows.append(entry)
        return rows
    doc = json.loads(path.read_text(encoding="utf-8"))
    items = doc if isinstance(doc, list) else doc.get("pois", [])
    return [i for i in items if isinstance(i, dict)]


def _finite_pair(v: Any) -> tuple[float, float] | None:
    if not isinstance(v, (list, tuple)) or len(v) < 2:
        return None
    try:
        x, y = float(v[0]), float(v[1])
    except (TypeError, ValueError):
        return None
    return (x, y) if math.isfinite(x) and math.isfinite(y) else None


def resolve_position(entry: dict[str, Any], nav: dict) -> tuple[float, float] | None:
    pos = _finite_pair(entry.get("position"))
    if pos:
        return pos
    if "frame" not in entry:
        return None
    traj = nav.get("trajectory") or []
    try:
        i = int(entry["frame"])
    except (TypeError, ValueError):
        return None
    if not traj or not 0 <= i < len(traj):
        return None
    x, y = float(traj[i][0]), float(traj[i][1])
    ahead = float(entry.get("ahead_m", 0) or 0)
    if ahead:
        # walk direction from a few frames of trajectory around i
        j0, j1 = max(0, i - 3), min(len(traj) - 1, i + 3)
        dx, dy = traj[j1][0] - traj[j0][0], traj[j1][1] - traj[j0][1]
        n = math.hypot(dx, dy)
        if n > 1e-6:
            x, y = x + dx / n * ahead, y + dy / n * ahead
    return (x, y)


def validate(entries: list[dict[str, Any]], ng: NavGrid) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    reach = ng.reachable()
    warnings: list[str] = []
    errors: list[str] = []
    out: list[dict[str, Any]] = []
    ids: set[str] = set()
    names: dict[str, str] = {}

    for k, entry in enumerate(entries):
        label = str(entry.get("name") or f"#{k}")
        name = str(entry.get("name") or "").strip()
        if not name:
            errors.append(f"{label}: missing name")
            continue
        pos = resolve_position(entry, ng.nav)
        if not pos:
            errors.append(f"{name}: needs position [x, y] or a valid trajectory frame")
            continue

        pid = slugify(str(entry.get("id") or name))
        base, n = pid, 2
        while pid in ids:
            pid = f"{base}-{n}"
            n += 1
        if pid != base:
            warnings.append(f"{name}: duplicate id '{base}' renamed to '{pid}'")
        ids.add(pid)

        key = name.lower()
        if key in names:
            warnings.append(f"{name}: same name as '{names[key]}' -- search will show both")
        names[key] = pid

        category = str(entry.get("category") or "other").strip().lower()
        if category not in CATEGORIES:
            warnings.append(f"{name}: unknown category '{category}', using 'other'")
            category = "other"

        cx, cy = ng.to_cell(*pos)
        if not ng.in_bounds(cx, cy):
            warnings.append(f"{name}: outside the scanned grid at ({pos[0]:.2f}, {pos[1]:.2f})")

        poi: dict[str, Any] = {
            "id": pid,
            "name": name,
            "category": category,
            "position": [round(pos[0], 3), round(pos[1], 3)],
        }
        for key in ("room", "description"):
            if entry.get(key):
                poi[key] = str(entry[key]).strip()
        aliases = entry.get("aliases") or []
        if isinstance(aliases, str):
            aliases = [a.strip() for a in aliases.split("|")]
        aliases = [str(a).strip() for a in aliases if str(a).strip()]
        if aliases:
            poi["aliases"] = aliases
        try:
            height = float(entry.get("height", DEFAULT_HEIGHT_M))
        except (TypeError, ValueError):
            height = DEFAULT_HEIGHT_M
        poi["height"] = round(min(max(height, 0.2), 3.0), 2)

        view = entry.get("view") if isinstance(entry.get("view"), dict) else {}
        at = _finite_pair(view.get("at")) if view else None
        if at:
            acx, acy = ng.to_cell(*at)
            if not (ng.in_bounds(acx, acy) and reach[acy, acx]):
                warnings.append(f"{name}: authored view.at is not reachable on foot")
        else:
            cell = (ng.nearest_cell(pos[0], pos[1], reach, STANDPOINT_MAX_M, STANDPOINT_MIN_M)
                    or ng.nearest_cell(pos[0], pos[1], reach, STANDPOINT_MAX_M))
            if cell is None:
                warnings.append(f"{name}: no reachable floor within {STANDPOINT_MAX_M} m")
            else:
                at = ng.to_world(*cell)
        if at:
            poi["view"] = {"at": [round(at[0], 3), round(at[1], 3)]}
            if view and "heading" in view:
                try:
                    poi["view"]["heading"] = float(view["heading"])
                except (TypeError, ValueError):
                    pass
            poi["approach_m"] = round(math.hypot(at[0] - pos[0], at[1] - pos[1]), 2)
        out.append(poi)

    report = {
        "stage": "pois",
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        "pois_in": len(entries),
        "pois_out": len(out),
        "warnings": warnings,
        "errors": errors,
        "categories": {c: sum(1 for p in out if p["category"] == c) for c in CATEGORIES if any(p["category"] == c for p in out)},
    }
    return out, report


def run_pois(target: Path, seed: Path) -> dict[str, Any]:
    target = Path(target)
    ng = NavGrid.load(target)
    entries = read_seed(seed)
    pois, report = validate(entries, ng)
    # A web bundle has nav.json at its root; a capture dir has nav/nav.json.
    out_dir = target if (target / "nav.json").exists() else target / "pois"
    out_dir.mkdir(parents=True, exist_ok=True)
    doc = {"version": 1, "capture": ng.nav.get("capture") or target.name, "pois": pois}
    (out_dir / "pois.json").write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    (out_dir / "pois_report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"[pois] {report['pois_out']}/{report['pois_in']} points -> {out_dir / 'pois.json'}")
    for w in report["warnings"]:
        print(f"  WARN  {w}")
    for e in report["errors"]:
        print(f"  ERROR {e}")
    return report
