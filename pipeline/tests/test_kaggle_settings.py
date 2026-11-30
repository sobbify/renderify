"""Per-run Kaggle settings: the kernels expose a marker that push_video.ps1
replaces with os.environ.setdefault(...) lines. This mirrors that replacement
in Python and checks the kernels then pick the settings up."""
from __future__ import annotations

import importlib.util
import os
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
KERNELS = {
    "pipeline": ROOT / "kaggle" / "kernels" / "namma_pipeline" / "namma_pipeline.py",
    "splat": ROOT / "kaggle" / "kernels" / "namma_splat" / "namma_splat.py",
}
MARKER = "# @@NM_SETTINGS@@"


def inject(src: str, settings: dict[str, str]) -> str:
    """Same rule as Copy-KernelWithSettings in kaggle/tools/push_video.ps1."""
    lines = src.split("\n")
    idx = next(i for i, l in enumerate(lines) if l.startswith(MARKER))
    new = ["# settings written by push_video.ps1"] + [f'os.environ.setdefault("{k}", "{v}")' for k, v in settings.items()]
    return "\n".join(lines[:idx] + new + lines[idx + 1:])


def load(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)   # kernels only run main() under __main__
    return mod


@pytest.mark.parametrize("which", list(KERNELS))
def test_marker_present_once_before_settings_are_read(which):
    src = KERNELS[which].read_text(encoding="utf-8")
    assert src.count(MARKER) == 1
    assert src.index(MARKER) < src.index('os.environ.get("NM_')
    assert "import os" in src[: src.index(MARKER)]


def test_injected_settings_reach_both_kernels(tmp_path, monkeypatch):
    for k in ("NM_FEATURES", "NM_FLOOR", "NM_SPLAT_CLEAN", "NM_CEILING"):
        monkeypatch.delenv(k, raising=False)
    settings = {"NM_FEATURES": "disk_lightglue", "NM_FLOOR": "lowest", "NM_SPLAT_CLEAN": "1", "NM_CEILING": "2.4"}
    for which, path in KERNELS.items():
        out = tmp_path / path.name
        out.write_text(inject(path.read_text(encoding="utf-8"), settings), encoding="utf-8")
        mod = load(out, f"k_{which}")
        assert mod.FLOOR == "lowest"
        if which == "pipeline":
            assert mod.FEATURES == "disk_lightglue"
    assert os.environ["NM_SPLAT_CLEAN"] == "1"      # read at convert() time in the splat kernel


def test_untouched_kernels_keep_original_defaults(monkeypatch):
    for k in ("NM_FEATURES", "NM_FLOOR"):
        monkeypatch.delenv(k, raising=False)
    p = load(KERNELS["pipeline"], "k_plain_pipeline")
    s = load(KERNELS["splat"], "k_plain_splat")
    assert (p.FEATURES, p.FLOOR, s.FLOOR) == ("sift", "largest", "largest")


def test_splat_kernel_passes_floor_to_both_geometry_calls():
    src = KERNELS["splat"].read_text(encoding="utf-8")
    assert src.count('"--floor", FLOOR]') == 2


def test_push_video_uses_settings_copy_for_both_kernels():
    ps = (ROOT / "kaggle" / "tools" / "push_video.ps1").read_text(encoding="utf-8")
    assert ps.count("Copy-KernelWithSettings (Join-Path") == 2
    assert "Copy-Item (Join-Path $NammaRoot 'kaggle\\kernels" not in ps
    for p in ("$Features", "$Floor", "$CleanSplat", "$Ceiling"):
        assert p in ps


def test_splat_kernel_ceiling_defaults_to_auto():
    src = KERNELS["splat"].read_text(encoding="utf-8")
    assert 'os.environ.get("NM_CEILING", "auto")' in src
    ps = (ROOT / "kaggle" / "tools" / "push_video.ps1").read_text(encoding="utf-8")
    assert "[string]$Ceiling = 'auto'" in ps


def test_pipeline_kernel_defers_floorless_geometry(tmp_path, monkeypatch):
    """A sparse cloud without a floor must not stop the run before the GPU stage."""
    import subprocess
    mod = load(KERNELS["pipeline"], "k_defer")
    calls = []

    def fake_run_stage(args):
        calls.append(args[0])
        if args[0] == "geometry":
            raise subprocess.CalledProcessError(1, ["geometry"])
    run = tmp_path / "run"
    (run / "sfm").mkdir(parents=True)
    (run / "sfm" / "sfm_report.json").write_text('{"warnings": ["only 39% of frames registered"]}')
    video = tmp_path / "v.mp4"
    video.write_bytes(b"x")
    monkeypatch.setattr(mod, "RUN", run)
    monkeypatch.setattr(mod, "OUT", tmp_path / "out")
    monkeypatch.setattr(mod, "stage_code", lambda: None)
    monkeypatch.setattr(mod, "ensure_pycolmap", lambda: "4.2.1")
    monkeypatch.setattr(mod, "find_video", lambda: video)
    monkeypatch.setattr(mod, "run_stage", fake_run_stage)
    mod.main()
    text = (tmp_path / "out" / "summary.txt").read_text()
    assert "status      ok" in text
    assert "deferred" in text and "39%" in text
    assert calls == ["frames", "sfm", "geometry", "qa"]          # no package without nav


@pytest.mark.parametrize("script", ["push_video.ps1", "resume_video.ps1"])
@pytest.mark.parametrize("shape", ['  "machine_shape": "NvidiaTeslaT4",', '  "machine_shape": "NvidiaTeslaP100",', ""])
def test_splat_metadata_is_valid_json_for_every_gpu_choice(script, shape):
    import json
    import re
    ps = (ROOT / "kaggle" / "tools" / script).read_text(encoding="utf-8")
    m = re.search(r'\$splatMeta = @"\n(.*?)\n"@', ps, re.S)
    assert m, "splat metadata here-string not found"
    body = m.group(1)
    for var, val in {"$splatRef": "u/namma-splat-x", "$slug": "x", "$CodeDataset": "u/namma-code",
                     "$captureDataset": "u/namma-capture-x", "$shapeLine": shape}.items():
        body = body.replace(var, val)
    meta = json.loads(body)
    assert meta["enable_gpu"] is True
    assert meta.get("machine_shape") == (shape.split('"')[3] if shape else None)
    assert "$Gpu" in ps and "'t4'" in ps


def test_resume_repush_deletes_then_pushes():
    ps = (ROOT / "kaggle" / "tools" / "resume_video.ps1").read_text(encoding="utf-8")
    assert "kaggle kernels delete $splatRef --yes" in ps
    assert ps.index("kaggle kernels delete") < ps.index("kaggle kernels push")
    assert "return 'queued'" in ps
