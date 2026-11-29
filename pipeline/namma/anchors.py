"""Stage -- anchors: printable QR signs that tell a phone where it is.

The AR view (web/src/ar.ts) has no tracking of its own. When the phone scans
one of these signs it snaps the walker to the sign's recorded pose, then
dead-reckons from there. This stage chooses (or checks) the sign spots and
writes everything needed to print and mount them.

Placement
---------
    --auto N         N spots spread evenly along the walked trajectory; the
                     reader faces the direction of travel at that spot
    --seed file      hand-placed list: {"anchors": [{"id", "label",
                     "position": [x, y], "heading_deg": 90}, ...]}

Output (next to nav.json for a web bundle, else <capture>/anchors/):
    anchors.json     id, label, position, heading (rad), payload
    anchors.html     print sheet: one A5-ish card per sign, QR + mounting note

QR payloads are viewer links (--base-url, e.g. the GitHub Pages URL) so a
plain phone camera opens the viewer at the sign, or "ag:<capture>:<id>"
otherwise. QR images need the optional `qrcode` package; without it the sheet
prints the payload text and a note to generate the codes elsewhere.
"""
from __future__ import annotations

import base64
import html
import io
import json
import math
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import numpy as np

from .navgrid import NavGrid
from .pois import slugify

MIN_SPACING_M = 2.0
COMPASS = ["+X", "+X+Y", "+Y", "-X+Y", "-X", "-X-Y", "-Y", "+X-Y"]


def payload_for(capture: str, anchor_id: str, base_url: str | None) -> str:
    if base_url:
        sep = "&" if "?" in base_url else "?"
        return f"{base_url}{sep}{urlencode({'capture': capture, 'anchor': anchor_id})}"
    return f"ag:{capture}:{anchor_id}"


def _arc_lengths(traj: np.ndarray) -> np.ndarray:
    seg = np.hypot(np.diff(traj[:, 0]), np.diff(traj[:, 1]))
    return np.concatenate([[0.0], np.cumsum(seg)])


def auto_anchors(ng: NavGrid, count: int) -> list[dict[str, Any]]:
    """Evenly spaced spots on the walked path, reader facing the walk direction."""
    traj = np.asarray([[p[0], p[1]] for p in ng.nav.get("trajectory", [])], dtype=np.float64)
    if len(traj) < 2 or count <= 0:
        return []
    s = _arc_lengths(traj)
    total = float(s[-1])
    if total <= 0:
        return []
    # Keep away from the very ends: people start/finish in odd poses there.
    targets = np.linspace(0.08 * total, 0.92 * total, count) if count > 1 else np.array([0.5 * total])
    out = []
    for k, t in enumerate(targets):
        i = int(np.clip(np.searchsorted(s, t), 1, len(traj) - 1))
        a, b = traj[i - 1], traj[i]
        u = (t - s[i - 1]) / max(s[i] - s[i - 1], 1e-9)
        x, y = a + (b - a) * u
        # heading from a wider window so jitter doesn't flip it
        j0 = int(np.clip(np.searchsorted(s, t - 0.6), 0, len(traj) - 1))
        j1 = int(np.clip(np.searchsorted(s, t + 0.6), 0, len(traj) - 1))
        d = traj[j1] - traj[j0]
        heading = math.atan2(d[1], d[0]) if np.hypot(*d) > 1e-6 else 0.0
        out.append({"id": f"a{k + 1}", "label": f"Anchor {k + 1}", "position": [float(x), float(y)],
                    "heading": heading})
    return out


def read_seed(path: Path) -> list[dict[str, Any]]:
    doc = json.loads(Path(path).read_text(encoding="utf-8"))
    items = doc if isinstance(doc, list) else doc.get("anchors", [])
    out = []
    for k, it in enumerate(items):
        if not isinstance(it, dict):
            continue
        heading = it.get("heading")
        if heading is None and "heading_deg" in it:
            heading = math.radians(float(it["heading_deg"]))
        out.append({
            "id": slugify(str(it.get("id") or it.get("label") or f"a{k + 1}")),
            "label": str(it.get("label") or it.get("id") or f"Anchor {k + 1}"),
            "position": it.get("position"),
            "heading": heading,
        })
    return out


def validate(anchors: list[dict[str, Any]], ng: NavGrid) -> tuple[list[dict[str, Any]], list[str]]:
    reach = ng.reachable()
    warnings: list[str] = []
    kept: list[dict[str, Any]] = []
    seen: set[str] = set()
    for a in anchors:
        try:
            x, y = float(a["position"][0]), float(a["position"][1])
            heading = float(a["heading"])
        except (KeyError, TypeError, ValueError, IndexError):
            warnings.append(f"{a.get('id')}: needs position [x, y] and heading / heading_deg -- dropped")
            continue
        if a["id"] in seen:
            warnings.append(f"{a['id']}: duplicate id -- dropped")
            continue
        seen.add(a["id"])
        cx, cy = ng.to_cell(x, y)
        if not (ng.in_bounds(cx, cy) and reach[cy, cx]):
            warnings.append(f"{a['id']}: ({x:.2f}, {y:.2f}) is not reachable floor; the AR walker would start stuck")
        for b in kept:
            d = math.hypot(b["position"][0] - x, b["position"][1] - y)
            if d < MIN_SPACING_M:
                warnings.append(f"{a['id']}: only {d:.1f} m from {b['id']} (signs this close add little)")
        kept.append({**a, "position": [round(x, 3), round(y, 3)], "heading": round(math.atan2(math.sin(heading), math.cos(heading)), 4)})
    return kept, warnings


def qr_data_uri(text: str) -> str | None:
    try:
        import qrcode  # optional
    except ImportError:
        return None
    img = qrcode.make(text, box_size=10, border=2)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def facing_label(heading: float) -> str:
    k = int(round((heading % (2 * math.pi)) / (math.pi / 4))) % 8
    return COMPASS[k]


def write_sheet(path: Path, capture: str, anchors: list[dict[str, Any]]) -> bool:
    cards = []
    have_qr = True
    for a in anchors:
        uri = qr_data_uri(a["payload"])
        have_qr &= uri is not None
        code = (f'<img src="{uri}" alt="QR for {html.escape(a["id"])}">' if uri
                else f'<pre class="payload">{html.escape(a["payload"])}</pre>')
        cards.append(f"""
  <section class="card">
    <header><span>{html.escape(capture.upper())}</span><b>{html.escape(a['id'].upper())}</b></header>
    <h1>{html.escape(a['label'])}</h1>
    {code}
    <p>Stand at <b>({a['position'][0]:.2f}, {a['position'][1]:.2f}) m</b> on the plan, facing
       <b>{facing_label(a['heading'])}</b> ({math.degrees(a['heading']):.0f}&deg;).
       Tape this sheet at eye level straight ahead of you.</p>
    <small>Scan with the viewer's AR mode, or any camera if the code is a link.</small>
  </section>""")
    note = "" if have_qr else (
        '<p class="note">QR images were not generated (pip install qrcode). '
        'Encode each payload with any QR generator before printing.</p>')
    doc = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>{html.escape(capture)} anchors</title>
<style>
  @page {{ size: A4; margin: 12mm; }}
  body {{ font: 13px/1.45 "IBM Plex Mono", ui-monospace, monospace; color: #111; background: #f3f0e8; margin: 0; }}
  .note {{ margin: 12px; padding: 10px; border: 3px solid #111; background: #d7ff3f; }}
  .card {{ break-inside: avoid; page-break-inside: avoid; margin: 12px; padding: 14px; border: 3px solid #111;
           background: #fff; box-shadow: 8px 8px 0 #111; max-width: 520px; }}
  header {{ display: flex; justify-content: space-between; font-weight: 700; letter-spacing: .1em; color: #ff4d32; }}
  h1 {{ font: 700 40px/1 "Space Grotesk", sans-serif; letter-spacing: -.05em; margin: 8px 0 12px; }}
  img {{ display: block; width: 62mm; height: 62mm; image-rendering: pixelated; border: 3px solid #111; }}
  .payload {{ font-size: 15px; padding: 12px; border: 3px dashed #111; white-space: pre-wrap; word-break: break-all; }}
  small {{ color: #555; }}
</style></head><body>{note}{''.join(cards)}
</body></html>
"""
    Path(path).write_text(doc, encoding="utf-8")
    return have_qr


def run_anchors(target: Path, seed: Path | None = None, count: int = 0,
                base_url: str | None = None) -> dict[str, Any]:
    target = Path(target)
    ng = NavGrid.load(target)
    capture = str(ng.nav.get("capture") or target.name)
    if seed:
        raw = read_seed(seed)
    else:
        raw = auto_anchors(ng, count or 4)
    anchors, warnings = validate(raw, ng)
    for a in anchors:
        a["payload"] = payload_for(capture, a["id"], base_url)
    out_dir = target if (target / "nav.json").exists() else target / "anchors"
    out_dir.mkdir(parents=True, exist_ok=True)
    doc = {"version": 1, "capture": capture, "anchors": anchors}
    (out_dir / "anchors.json").write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    have_qr = write_sheet(out_dir / "anchors.html", capture, anchors)
    report = {"stage": "anchors", "time": time.strftime("%Y-%m-%d %H:%M:%S"),
              "anchors": len(anchors), "qr_images": have_qr, "warnings": warnings}
    (out_dir / "anchors_report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"[anchors] {len(anchors)} signs -> {out_dir / 'anchors.json'} "
          f"(print sheet: anchors.html{'' if have_qr else ', payload text only'})")
    for w in warnings:
        print(f"  WARN  {w}")
    return report
