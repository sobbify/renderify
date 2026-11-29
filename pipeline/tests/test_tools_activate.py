"""tools/activate_capture.py: staging a bundle and writing the space catalogue."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("activate_capture", ROOT / "tools" / "activate_capture.py")
ac = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ac)


def _bundle(d: Path) -> Path:
    d.mkdir(parents=True)
    (d / "nav.json").write_text("{}")
    (d / "pois.json").write_text('{"pois": []}')
    (d / "junk.tmp").write_text("x")
    return d


def test_activate_copies_known_files_and_labels(tmp_path):
    src = _bundle(tmp_path / "runs" / "home" / "web")
    dest_root = tmp_path / "artifacts"
    dest = ac.activate(src, "home", label="Home, 3 rooms", dest_root=dest_root)
    assert sorted(p.name for p in dest.iterdir()) == ["meta.json", "nav.json", "pois.json"]
    assert json.loads((dest / "meta.json").read_text())["label"] == "Home, 3 rooms"
    ex = ac.write_catalogue(dest_root)
    assert ex == [{"id": "home", "label": "Home, 3 rooms", "captureUrl": "?capture=home",
                   "meta": {"label": "Home, 3 rooms"}}]
    assert json.loads((dest_root / "examples.json").read_text())["examples"][0]["id"] == "home"


def test_catalogue_skips_dirs_without_nav(tmp_path):
    (tmp_path / "empty").mkdir()
    _bundle(tmp_path / "lab-two")
    assert [e["label"] for e in ac.write_catalogue(tmp_path)] == ["Lab Two"]


def test_resolve_source_errors_helpfully(tmp_path):
    with pytest.raises(SystemExit):
        ac.resolve_source(str(tmp_path / "nope"))
    b = _bundle(tmp_path / "cap" / "web")
    assert ac.resolve_source(str(tmp_path / "cap")) == b.resolve()
