"""Stage a capture bundle where the viewer can load it, and refresh the catalogue.

The Pages workflow copies every test/<name>/web/ bundle into
web/public/artifacts/<name>/ and writes artifacts/examples.json. This does the
same thing locally, for one bundle at a time, so `npm run dev` shows exactly
what the deployed site will.

Usage (repository root):
    python tools/activate_capture.py south-hall-ucb
    python tools/activate_capture.py path/to/runs/home/web --name home --label "Home, 3 rooms"
    python tools/activate_capture.py --list          # what is staged / available
    python tools/activate_capture.py --catalogue     # only rebuild examples.json

A label given here is stored in the bundle's meta.json ("label") and shown in
the viewer's space picker.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / "web" / "public" / "artifacts"
REQUIRED = ("nav.json",)
OPTIONAL = ("meta.json", "cloud.ply", "splat.splat", "splat.ksplat", "pois.json",
            "anchors.json", "anchors.html", "occupancy.png")


def resolve_source(arg: str) -> Path:
    p = Path(arg)
    for cand in (p, p / "web", ROOT / "test" / arg / "web", ROOT / "test" / arg):
        if (cand / "nav.json").exists():
            return cand.resolve()
    raise SystemExit(f"no bundle with nav.json found for '{arg}' "
                     f"(looked in {p}, {p / 'web'}, test/{arg}/web)")


def write_catalogue(root: Path = ARTIFACTS) -> list[dict]:
    """Same shape as the Pages workflow's examples.json."""
    examples = []
    if root.exists():
        for d in sorted(root.iterdir()):
            if not d.is_dir() or not (d / "nav.json").exists():
                continue
            meta = {}
            if (d / "meta.json").exists():
                try:
                    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
                except json.JSONDecodeError:
                    meta = {}
            examples.append({
                "id": d.name,
                "label": meta.get("label") or d.name.replace("-", " ").title(),
                "captureUrl": f"?capture={d.name}",
                "meta": meta,
            })
        (root / "examples.json").write_text(json.dumps({"examples": examples}, indent=2) + "\n",
                                            encoding="utf-8")
    return examples


def activate(src: Path, name: str, label: str | None = None, dest_root: Path = ARTIFACTS) -> Path:
    dest = dest_root / name
    if dest.resolve() == src.resolve():
        copied = [f for f in REQUIRED + OPTIONAL if (src / f).exists()]
    else:
        dest.mkdir(parents=True, exist_ok=True)
        copied = []
        for f in REQUIRED + OPTIONAL:
            if (src / f).exists():
                shutil.copy2(src / f, dest / f)
                copied.append(f)
    if label:
        meta_path = dest / "meta.json"
        meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}
        meta["label"] = label
        meta_path.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    print(f"[activate] {name}: {', '.join(copied)}")
    print(f"           open http://127.0.0.1:5173/?capture={name}")
    return dest


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("bundle", nargs="?", help="test/<name>, a bundle dir, or a capture dir with web/")
    ap.add_argument("--name", help="capture id in the URL (default: derived from the path)")
    ap.add_argument("--label", help="human label for the space picker")
    ap.add_argument("--list", action="store_true", help="list staged and available bundles")
    ap.add_argument("--catalogue", action="store_true", help="only rebuild examples.json")
    args = ap.parse_args(argv)

    if args.list:
        staged = {e["id"] for e in write_catalogue()}
        available = sorted(p.parent.name for p in (ROOT / "test").glob("*/web/nav.json"))
        for n in sorted(staged | set(available)):
            flags = ("staged" if n in staged else "      ") + ("  test/" + n if n in available else "")
            print(f"  {n:28} {flags}")
        return 0
    if args.catalogue or not args.bundle:
        ex = write_catalogue()
        print(f"[activate] catalogue: {len(ex)} space(s)")
        return 0

    src = resolve_source(args.bundle)
    name = args.name or (src.parent.name if src.name == "web" else src.name)
    activate(src, name, args.label)
    ex = write_catalogue()
    print(f"[activate] catalogue: {len(ex)} space(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
