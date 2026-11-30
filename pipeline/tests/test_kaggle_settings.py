"""Per-run Kaggle settings: the kernels expose a marker that push_video.ps1
replaces with os.environ.setdefault(...) lines. This mirrors that replacement
in Python and checks the kernels then pick the settings up."""
from __future__ import annotations

import importlib.util
import os
import shutil
import json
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
    for cache in ("", ',\n    "u/namma-gsplat-cache"'):
        b = body
        for var, val in {"$splatRef": "u/namma-splat-x", "$slug": "x", "$CodeDataset": "u/namma-code",
                         "$captureDataset": "u/namma-capture-x", "$shapeLine": shape,
                         "$cacheLine": cache}.items():
            b = b.replace(var, val)
        meta = json.loads(b)
        assert ("u/namma-gsplat-cache" in meta["dataset_sources"]) == bool(cache)
    assert meta["enable_gpu"] is True
    assert meta.get("machine_shape") == (shape.split('"')[3] if shape else None)
    assert "$Gpu" in ps and "'t4'" in ps


def test_resume_repush_deletes_then_pushes():
    ps = (ROOT / "kaggle" / "tools" / "resume_video.ps1").read_text(encoding="utf-8")
    assert "kaggle kernels delete $splatRef --yes" in ps
    assert ps.index("kaggle kernels delete") < ps.index("kaggle kernels push")
    assert "return 'queued'" in ps


FAKE_NERFSTUDIO = {
    "nerfstudio/__init__.py": "",
    "nerfstudio/configs/__init__.py": "",
    "nerfstudio/data/__init__.py": "",
    "nerfstudio/data/dataparsers/__init__.py": "",
    "nerfstudio/data/dataparsers/nerfstudio_dataparser.py":
        "class NerfstudioDataParserConfig:\n    def __init__(self, **kw):\n        self.__dict__.update(kw)\n",
    "nerfstudio/configs/method_configs.py": '''
from types import SimpleNamespace as NS


class Cameras(list):
    width = [800]
    height = [1422]


class Trainer:
    def __init__(self, cfg):
        self.cfg = cfg
        self.pipeline = NS(datamanager=NS(train_dataset=NS(cameras=Cameras([0] * 42))),
                           model=NS(num_points=123456))
        self.calls = 0

    def setup(self):
        pass

    def train_iteration(self, step):
        self.calls += 1
        return 0.0

    def train(self):
        for step in range(self.cfg.max_num_iterations):
            self.train_iteration(step)
        assert self.calls == self.cfg.max_num_iterations


class Cfg:
    def __init__(self):
        self.viewer = NS(quit_on_train_completion=False)
        self.pipeline = NS(model=NS(cull_alpha_thresh=0.1),
                           datamanager=NS(camera_res_scale_factor=1.0, dataparser=None))

    def get_base_dir(self):
        return "base"

    def save_config(self):
        pass

    def setup(self, local_rank=0, world_size=1):
        return Trainer(self)


method_configs = {"splatfacto": Cfg()}
''',
}


def test_train_snippet_logs_progress(tmp_path):
    import subprocess
    import sys
    mod = load(KERNELS["splat"], "k_train_snippet")
    for rel, text in FAKE_NERFSTUDIO.items():
        p = tmp_path / "fake" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    script = tmp_path / "train_api.py"
    script.write_text(mod.TRAIN_SNIPPET, encoding="utf-8")
    env = dict(os.environ, PYTHONPATH=str(tmp_path / "fake"), NM_LOG_EVERY="250")
    r = subprocess.run([sys.executable, str(script), str(tmp_path), str(tmp_path / "ns"), "1000", "0.5"],
                       capture_output=True, text=True, env=env, timeout=60)
    assert r.returncode == 0, r.stderr
    lines = [l for l in r.stdout.splitlines() if l.startswith("[train]")]
    assert lines[0].startswith("[train] start: 1000 steps, 42 images at 800x1422 (res scale 0.5)")
    assert any(l.startswith("[train] first step after") for l in lines)
    steps = [l for l in lines if l.startswith("[train] step")]
    assert [l.split()[2] for l in steps] == ["50/1000", "250/1000", "500/1000", "750/1000", "1000/1000"]
    assert "s/step now" in steps[0] and "ETA" in steps[0] and "123,456 gaussians" in steps[0]
    assert lines[-1].startswith("[train] done in")
    assert r.stdout.rstrip().endswith("TRAIN_DONE")


def test_scripts_send_resolution_and_iterations():
    for script in ("push_video.ps1", "resume_video.ps1"):
        ps = (ROOT / "kaggle" / "tools" / script).read_text(encoding="utf-8")
        assert "[double]$Resolution = 0.5" in ps and "[int]$Iterations = 25000" in ps
        assert "NM_RES" in ps and "NM_ITERS" in ps
    src = KERNELS["splat"].read_text(encoding="utf-8")
    assert 'os.environ.get("NM_ITERS"' in src and 'os.environ.get("NM_RES"' in src



def test_gsplat_cache_roundtrip(tmp_path, monkeypatch):
    """A run that compiled gsplat saves the build; a matching later run restores it,
    a run on a different image ignores it."""
    mod = load(KERNELS["splat"], "k_cache")
    fp = {"python": "3.13.1", "torch": "2.6.0", "cuda": "12.4", "gsplat": "1.4.0", "arch": "7.5"}
    monkeypatch.setattr(mod, "gsplat_fingerprint", lambda: dict(fp))
    monkeypatch.setattr(mod, "log", lambda m: None)
    monkeypatch.setattr(mod, "OUT", tmp_path / "out1")
    monkeypatch.setattr(mod, "INPUT", tmp_path / "input_empty")
    (tmp_path / "input_empty").mkdir()
    # run 1: nothing cached -> "compile" -> save
    monkeypatch.setattr(mod, "TORCH_EXT", tmp_path / "ext1")
    assert mod.restore_gsplat_cache() is False
    assert os.environ["TORCH_EXTENSIONS_DIR"] == str(tmp_path / "ext1")
    so = tmp_path / "ext1" / "gsplat_cuda" / "gsplat_cuda.so"
    so.parent.mkdir(parents=True)
    so.write_bytes(b"ELF...")
    (so.parent / ".ninja_log").write_text("log")
    mod.save_gsplat_cache()
    saved = tmp_path / "out1" / "gsplat_cache"
    assert (saved / "gsplat-cache.tar.gz").exists()
    # run 2: the saved cache is attached as a dataset -> restored, no compile
    ds = tmp_path / "input" / "datasets" / "u" / "namma-gsplat-cache"
    ds.mkdir(parents=True)
    for f in saved.iterdir():
        (ds / f.name).write_bytes(f.read_bytes())
    monkeypatch.setattr(mod, "INPUT", tmp_path / "input")
    monkeypatch.setattr(mod, "TORCH_EXT", tmp_path / "ext2")
    assert mod.restore_gsplat_cache() is True
    assert (tmp_path / "ext2" / "gsplat_cuda" / "gsplat_cuda.so").read_bytes() == b"ELF..."
    assert (tmp_path / "ext2" / "gsplat_cuda" / ".ninja_log").exists()
    # run 3: Kaggle updated torch -> cache ignored
    fp["torch"] = "2.7.0"
    monkeypatch.setattr(mod, "TORCH_EXT", tmp_path / "ext3")
    assert mod.restore_gsplat_cache() is False
    assert not any((tmp_path / "ext3").rglob("*.so"))


def test_scripts_publish_and_attach_the_cache():
    for script in ("push_video.ps1", "resume_video.ps1"):
        ps = (ROOT / "kaggle" / "tools" / script).read_text(encoding="utf-8")
        assert "Publish-GsplatCache $splatName" in ps
        assert ps.index("$cacheLine = Get-GsplatCacheSourceLine") < ps.index('"$captureDataset"$cacheLine')
        assert ps.index("function Publish-GsplatCache") < ps.index("Publish-GsplatCache $splatName")


@pytest.mark.parametrize("gpu,shape", [("true", '  "machine_shape": "NvidiaTeslaT4",'), ("false", "")])
def test_pipeline_metadata_json_with_and_without_gpu(gpu, shape):
    import json
    import re
    ps = (ROOT / "kaggle" / "tools" / "push_video.ps1").read_text(encoding="utf-8")
    body = re.search(r'\$kernelMeta = @"\n(.*?)\n"@', ps, re.S).group(1)
    for var, val in {"$kernelRef": "u/namma-pipeline-x", "$slug": "x", "$CodeDataset": "u/namma-code",
                     "$videoDataset": "u/namma-x-video", "$pipeGpu": gpu, "$pipeShapeLine": shape}.items():
        body = body.replace(var, val)
    meta = json.loads(body)
    assert meta["enable_gpu"] is (gpu == "true")
    assert "if ($Features -eq 'disk_lightglue')" in ps and "[switch]$ReuseVideo" in ps



@pytest.mark.parametrize("layout", ["tarball", "extracted", "extracted-in-archive-named-dir"])
def test_gsplat_cache_restores_whatever_kaggle_mounted(tmp_path, monkeypatch, layout):
    """Kaggle unpacks uploaded archives: the cache may arrive as the .tar.gz or as folders."""
    import tarfile
    mod = load(KERNELS["splat"], "k_cache_layout")
    fp = {"python": "3.13.16", "torch": "2.11.0+cu130", "cuda": "13.0", "gsplat": "1.4.0", "arch": "7.5"}
    monkeypatch.setattr(mod, "gsplat_fingerprint", lambda: dict(fp))
    monkeypatch.setattr(mod, "log", lambda m: None)
    build = tmp_path / "build" / "gsplat_cuda"
    build.mkdir(parents=True)
    (build / "gsplat_cuda.so").write_bytes(b"ELF")
    (build / "x.cuda.o").write_bytes(b"o")
    ds = tmp_path / "input" / "datasets" / "u" / "namma-gsplat-cache"
    ds.mkdir(parents=True)
    (ds / "gsplat-cache.json").write_text(json.dumps({"fingerprint": fp}))
    if layout == "tarball":
        with tarfile.open(ds / "gsplat-cache.tar.gz", "w:gz") as tf:
            tf.add(tmp_path / "build", arcname=".")
    elif layout == "extracted":
        shutil.copytree(build, ds / "gsplat_cuda")
    else:
        shutil.copytree(build, ds / "gsplat-cache.tar.gz" / "gsplat_cuda")
    monkeypatch.setattr(mod, "INPUT", tmp_path / "input")
    monkeypatch.setattr(mod, "TORCH_EXT", tmp_path / "ext")
    assert mod.restore_gsplat_cache() is True
    so = tmp_path / "ext" / "gsplat_cuda" / "gsplat_cuda.so"
    assert so.read_bytes() == b"ELF"
    assert so.stat().st_mtime > (build / "gsplat_cuda.so").stat().st_mtime - 1


GSPLAT_C = r"""
#include <Python.h>
static PyObject* hello(PyObject* s, PyObject* a) { return PyUnicode_FromString("prebuilt"); }
static PyMethodDef M[] = {{"hello", hello, METH_NOARGS, ""}, {0}};
static struct PyModuleDef D = {PyModuleDef_HEAD_INIT, "gsplat_cuda", 0, -1, M};
PyMODINIT_FUNC PyInit_gsplat_cuda(void) { return PyModule_Create(&D); }
"""

FAKE_GSPLAT = {
    "gsplat/__init__.py": "from .cuda import _backend\n",
    "gsplat/cuda/__init__.py": "",
    # mirrors gsplat 1.4.0: prebuilt module first, JIT build otherwise
    "gsplat/cuda/_backend.py":
        "try:\n    from gsplat import csrc as _C\n"
        "except ImportError:\n    raise SystemExit('JIT BUILD PATH TAKEN')\n",
}


@pytest.mark.skipif(shutil.which("gcc") is None, reason="needs a C compiler")
def test_train_snippet_uses_prebuilt_gsplat_without_jit(tmp_path):
    import subprocess
    import sys
    import sysconfig
    ext = tmp_path / "torch_ext" / "gsplat_cuda"
    ext.mkdir(parents=True)
    (tmp_path / "m.c").write_text(GSPLAT_C)
    subprocess.run(["gcc", "-shared", "-fPIC", "-I", sysconfig.get_paths()["include"],
                    str(tmp_path / "m.c"), "-o", str(ext / "gsplat_cuda.so")], check=True)
    mod = load(KERNELS["splat"], "k_preload")
    fake = dict(FAKE_NERFSTUDIO)
    fake.update(FAKE_GSPLAT)
    fake["nerfstudio/configs/method_configs.py"] = (
        "import gsplat\nassert gsplat.cuda._backend._C.hello() == 'prebuilt'\n"
        + FAKE_NERFSTUDIO["nerfstudio/configs/method_configs.py"])
    for rel, text in fake.items():
        p = tmp_path / "fake" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    script = tmp_path / "train_api.py"
    script.write_text(mod.TRAIN_SNIPPET, encoding="utf-8")
    env = dict(os.environ, PYTHONPATH=str(tmp_path / "fake"), TORCH_EXTENSIONS_DIR=str(tmp_path / "torch_ext"))
    r = subprocess.run([sys.executable, str(script), str(tmp_path), str(tmp_path / "ns"), "100", "0.5"],
                       capture_output=True, text=True, env=env, timeout=120)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "gsplat CUDA: using prebuilt" in r.stdout
    assert "JIT BUILD PATH TAKEN" not in r.stdout + r.stderr
    # without a prebuilt .so the snippet leaves gsplat to its own path
    env["TORCH_EXTENSIONS_DIR"] = str(tmp_path / "empty")
    r2 = subprocess.run([sys.executable, str(script), str(tmp_path), str(tmp_path / "ns"), "100", "0.5"],
                        capture_output=True, text=True, env=env, timeout=120)
    assert "JIT BUILD PATH TAKEN" in r2.stdout + r2.stderr


def test_export_snippet_preloads_too():
    mod = load(KERNELS["splat"], "k_export_snip")
    assert "_preload_gsplat()" in mod.EXPORT_SNIPPET
    assert mod.EXPORT_SNIPPET.index("_preload_gsplat()") < mod.EXPORT_SNIPPET.index("_orig_load = torch.load")
