"""Kaggle kernel (GPU): depth fusion + dense nav + splat training for a capture.

Input:  namma-capture-v1 dataset = { frames.zip, transforms.json, sparse.ply,
         poses.json, sparse_txt.zip } (fetched from the namma-pipeline kernel)

Flow (deliberate order -- cheap artifacts first, so a trainer failure never
wastes the run):
    1. metric depth fusion        -> depth/map.npz (dense, meters) + scale.json
    2. geometry on the dense map  -> nav/nav.json (metric costmap) + outline
    3. capture QA                 -> capture_qa.json/md
    4. splatfacto training        -> splat.ply (raw 3DGS)
    5. web conversion             -> splat.splat (32 bytes/gaussian)

Output: /kaggle/working/out/ (fetched with kaggle/tools/fetch_output.ps1)
"""

import json
import os
import shutil
import subprocess
import sys
import tarfile
import time
import traceback
import zipfile
from pathlib import Path

# @@NM_SETTINGS@@ -- kaggle/tools/push_video.ps1 replaces this line with the
# run's settings (os.environ.setdefault("NM_...", ...)). Left as is, defaults apply.

INPUT = Path("/kaggle/input")
WORK = Path("/kaggle/working")          
SCRATCH = Path("/tmp/namma")            
OUT = WORK / "out"
CODE = SCRATCH / "code"
RUN = SCRATCH / "run"
NS_OUT = SCRATCH / "ns"
ITERS = os.environ.get("NM_ITERS", "25000")
RES = os.environ.get("NM_RES", "1.0")   
MAX_GAUSSIANS = os.environ.get("NM_MAX_GAUSSIANS", "1500000")
# NM_FLOOR=lowest: floor = lowest supported horizontal plane (ignores beds/tables).
# The nav map that ships is built here, from the dense depth cloud.
FLOOR = os.environ.get("NM_FLOOR", "largest")


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def stage_code() -> None:
    """Extract our pipeline source (code.tar preferred; loose package fallback)."""
    tar = next(INPUT.glob("**/code.tar"), None)
    if tar:
        CODE.mkdir(parents=True, exist_ok=True)
        with tarfile.open(tar) as t:
            t.extractall(CODE)
    else:
        cli = next(INPUT.glob("**/namma/cli.py"), None)
        if not cli:
            raise SystemExit("no code.tar and no namma/cli.py under /kaggle/input "
                             "(dataset namma-code missing?)")
        shutil.copytree(cli.parents[1], CODE, dirs_exist_ok=True)
    log(f"code: {sorted(p.name for p in CODE.iterdir())}")


def stage_capture() -> None:
    """Build the capture dir layout the pipeline's stages expect.

    Accepts either shipping form: Kaggle datasets sometimes expose uploaded
    archives pre-extracted (we saw frames.zip arrive as frames/*.jpg), so
    frames/sparse_txt may arrive as zip files or as plain directories, and the
    dataset root may sit at a different mount name. Find it by content, not by
    name, and keep both branch handlers.
    """
    def looks_like_capture(p: Path) -> bool:
        return ((p / "transforms.json").exists() or (p / "frames.zip").exists()
                or (p / "frames").is_dir() or (p / "poses.json").exists())

    def find_root() -> Path | None:
        
        for p in sorted(INPUT.glob("namma-capture-v1*")):
            if p.is_dir() and looks_like_capture(p):
                return p
        
        for marker in ("**/transforms.json", "**/frames.zip", "**/poses.json"):
            for p in sorted(INPUT.glob(marker)):
                cand = p.parent
                if looks_like_capture(cand):
                    return cand
        return None

    root = find_root()
    if root is None:
        tree = [str(p.relative_to(INPUT)) for p in sorted(INPUT.rglob("*"))[:80]]
        raise SystemExit("capture dataset namma-capture-v1 not found; "
                         "/kaggle/input tree (first 80):\n" + "\n".join(tree))
    log(f"capture root: {root}")

    RUN.mkdir(parents=True, exist_ok=True)

    def stage_archive(stem: str, dst: Path) -> None:
        z = root / f"{stem}.zip"
        d = root / stem
        if z.exists():
            with zipfile.ZipFile(z) as zf:
                zf.extractall(dst)
        elif d.is_dir():
            shutil.copytree(d, dst, dirs_exist_ok=True)
        else:
            raise SystemExit(f"capture dataset has neither {stem}.zip nor {stem}/")

    stage_archive("frames", RUN / "frames")
    for f in ("transforms.json", "sparse.ply"):
        shutil.copy2(root / f, RUN / f)

    sfm = RUN / "sfm"
    sfm.mkdir(exist_ok=True)
    shutil.copy2(root / "poses.json", sfm / "poses.json")
    stage_archive("sparse_txt", sfm / "sparse_txt")
    shutil.copy2(root / "sparse.ply", sfm / "sparse.ply")
    log(f"capture staged: {len(list((RUN / 'frames').glob('*.jpg')))} frames")


def run_stage(args: list[str]) -> None:
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    log(f"run: {' '.join(args)}")
    subprocess.run([sys.executable, "-m", "namma.cli", *args],
                   cwd=CODE, env=env, check=True)


def ensure_nerfstudio() -> str:
    import importlib.metadata

    try:
        import nerfstudio  
    except ImportError:
        log("nerfstudio missing; pip install (this takes a few minutes)")
        r = subprocess.run([sys.executable, "-m", "pip", "install", "-q",
                            "nerfstudio==1.1.5"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit(f"pip install nerfstudio failed:\n{(r.stderr or '')[-2000:]}")
        import importlib
        importlib.invalidate_caches()
    
    
    return importlib.metadata.version("nerfstudio")


def ensure_transformers() -> None:
    try:
        import transformers  
    except ImportError:
        log("transformers missing; pip install")
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "transformers"],
                       check=True)


def check_cuda() -> None:
    code = ("import torch;"
            "print(torch.cuda.is_available(), torch.cuda.device_count(), "
            "torch.__version__, torch.version.cuda, "
            "torch.cuda.get_device_name(0) if torch.cuda.is_available() else '-')")
    r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    log(f"cuda probe: {r.stdout.strip()} {r.stderr.strip()[:200]}")
    if "True" not in r.stdout:
        raise SystemExit("CUDA unavailable after install; refusing to train on CPU")


TRAIN_SNIPPET = r'''
"""Train splatfacto via nerfstudio's Python API (no tyro CLI).

`ns-train`'s dataparser is a tyro subcommand, and its flag grammar differs
between tyro versions (older: `--auto-scale-poses False`; 1.x: `--no-auto-scale-poses`)
and requires the `nerfstudio-data` token in a specific position. Building the
TrainerConfig directly is version-proof and logs every setting.
"""
import copy
import sys
from pathlib import Path


# ---- prebuilt gsplat: hand the compiled module to gsplat directly -------------
# gsplat.cuda._backend first tries `from gsplat import csrc`; only if that fails
# does it JIT-compile through torch's ninja build, which can decide a restored
# build dir is stale and recompile for ~30 min. Registering our compiled
# gsplat_cuda.so as gsplat.csrc skips that path entirely.
def _preload_gsplat():
    import importlib.machinery
    import importlib.util
    import os as _os
    import sys as _sys
    ext = _os.environ.get("TORCH_EXTENSIONS_DIR")
    so = _os.path.join(ext, "gsplat_cuda", "gsplat_cuda.so") if ext else ""
    if not so or not _os.path.exists(so):
        return
    try:
        import torch  # noqa: F401  (libtorch must be loaded before the extension)
        loader = importlib.machinery.ExtensionFileLoader("gsplat_cuda", so)
        spec = importlib.util.spec_from_loader("gsplat_cuda", loader, origin=so)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        _sys.modules["gsplat.csrc"] = mod
        print(f"[train] gsplat CUDA: using prebuilt {so} (no build step)", flush=True)
    except Exception as exc:  # fall back to gsplat's own JIT path
        _sys.modules.pop("gsplat.csrc", None)
        print(f"[train] gsplat CUDA: prebuilt module did not load ({exc}); gsplat will build it", flush=True)


_preload_gsplat()

from nerfstudio.configs.method_configs import method_configs
from nerfstudio.data.dataparsers.nerfstudio_dataparser import NerfstudioDataParserConfig

RUN = Path(sys.argv[1])
NS_OUT = Path(sys.argv[2])
ITERS = int(sys.argv[3])
RES = float(sys.argv[4])

cfg = copy.deepcopy(method_configs["splatfacto"])
cfg.output_dir = NS_OUT
cfg.experiment_name = "capture"
cfg.timestamp = "run1"
cfg.max_num_iterations = ITERS
cfg.viewer.quit_on_train_completion = True
cfg.pipeline.model.cull_alpha_thresh = 0.005
cfg.pipeline.datamanager.camera_res_scale_factor = RES
# Keep OUR frame: no auto-orient/center/scale, seed from the SfM cloud.
cfg.pipeline.datamanager.dataparser = NerfstudioDataParserConfig(
    data=RUN,
    orientation_method="none",
    center_method="none",
    auto_scale_poses=False,
    load_3D_points=True,
)
print("base dir:", cfg.get_base_dir(), flush=True)
print("dataparser:", cfg.pipeline.datamanager.dataparser, flush=True)
cfg.save_config()
trainer = cfg.setup(local_rank=0, world_size=1)
trainer.setup()

# ---- progress log: one "[train]" line every LOG_EVERY steps -------------------
# nerfstudio's own console output is a live table that is useless in a batch
# log, so time the steps ourselves. Trainer.train() calls
# self.train_iteration(step); an instance attribute wraps it without touching
# nerfstudio.
import os
import time

LOG_EVERY = max(1, int(os.environ.get("NM_LOG_EVERY", "250")))
try:
    import torch
    gpu = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu"
except Exception:
    gpu = "?"
try:
    cams = trainer.pipeline.datamanager.train_dataset.cameras
    size = f"{int(cams.width[0])}x{int(cams.height[0])}"
    nimg = len(cams)
except Exception:
    size, nimg = "?", "?"
print(f"[train] start: {ITERS} steps, {nimg} images at {size} (res scale {RES}), GPU {gpu}", flush=True)
print("[train] setting up gsplat CUDA code before the first step "
      "(seconds with the prebuilt cache, 10-20 min when it has to compile)", flush=True)

_orig_iter = trainer.train_iteration
_t = {"start": time.time(), "last": time.time(), "last_step": 0}


def _timed_iteration(step):
    out = _orig_iter(step)
    done = step + 1
    if done == 1:
        # gsplat builds/loads its CUDA code on the first rasterisation.
        print(f"[train] first step after {(time.time() - _t['start']) / 60:.1f} min "
              f"(includes gsplat CUDA setup)", flush=True)
        _t["start"], _t["last"], _t["last_step"] = time.time(), time.time(), 1
        return out
    if done % LOG_EVERY == 0 or done == ITERS or done == 50:
        now = time.time()
        span = max(1, done - _t["last_step"])
        per = (now - _t["last"]) / span
        avg = (now - _t["start"]) / done
        eta = (ITERS - done) * per
        extra = ""
        try:
            extra = f", {int(trainer.pipeline.model.num_points):,} gaussians"
        except Exception:
            pass
        print(f"[train] step {done}/{ITERS} ({100 * done / ITERS:.0f}%): {per:.3f} s/step now, "
              f"{avg:.3f} avg, elapsed {(now - _t['start']) / 60:.1f} min, "
              f"ETA {eta / 60:.1f} min{extra}", flush=True)
        _t["last"], _t["last_step"] = now, done
    return out


trainer.train_iteration = _timed_iteration
trainer.train()
print(f"[train] done in {(time.time() - _t['start']) / 60:.1f} min", flush=True)
print("TRAIN_DONE", flush=True)
'''


def train() -> Path:
    script = SCRATCH / "train_api.py"
    script.parent.mkdir(parents=True, exist_ok=True)
    script.write_text(TRAIN_SNIPPET, encoding="utf-8")
    cmd = [sys.executable, str(script), str(RUN), str(NS_OUT), ITERS, RES]
    log(" ".join(cmd))
    
    
    
    
    env = os.environ.copy()
    env["MAX_JOBS"] = os.environ.get("NM_MAX_JOBS", "1")
    env["TORCH_CUDA_ARCH_LIST"] = "7.5"          
    env["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"
    # Stream the trainer's output: "[train]" progress lines go straight to the
    # kernel log (visible live with `kaggle kernels logs`), everything is kept
    # in train_stdout.log, and the tail is reported if training fails.
    from collections import deque
    tail: deque[str] = deque(maxlen=120)
    saw_done = False
    full_log = SCRATCH / "train_stdout.log"
    t_start = time.time()
    with open(full_log, "w", encoding="utf-8") as fh:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, bufsize=1, env=env)
        assert proc.stdout is not None
        for line in proc.stdout:
            fh.write(line)
            tail.append(line)
            if line.startswith("[train]"):
                log(line.rstrip())
            if "TRAIN_DONE" in line:
                saw_done = True
            if time.time() - t_start > 6 * 3600:
                proc.kill()
                log("train: 6 h limit reached, stopping")
                break
        rc = proc.wait()
    log(f"train exit {rc}")
    try:
        OUT.mkdir(parents=True, exist_ok=True)
        shutil.copy2(full_log, OUT / "train_stdout.log")
    except Exception:
        pass
    if rc != 0 or not saw_done:
        raise SystemExit(f"training failed (exit {rc}):\n{''.join(tail)[-4000:]}")
    configs = sorted(NS_OUT.glob("capture/splatfacto/*/config.yml"))
    if not configs:
        raise SystemExit("no config.yml found after training")
    log(f"config: {configs[-1]}")
    return configs[-1]


EXPORT_SNIPPET = r'''
"""Export the trained splat, tolerating torch>=2.6's weights_only default.

nerfstudio 1.1.5 calls torch.load() without weights_only=..., while torch>=2.6
defaults it to True; our checkpoint records numpy scalars in the dataparser
metadata, which the strict loader rejects. The checkpoint was produced by our
own training run minutes earlier, so restore the legacy behaviour.
"""
import sys
from pathlib import Path

import torch

# ---- prebuilt gsplat: hand the compiled module to gsplat directly -------------
# gsplat.cuda._backend first tries `from gsplat import csrc`; only if that fails
# does it JIT-compile through torch's ninja build, which can decide a restored
# build dir is stale and recompile for ~30 min. Registering our compiled
# gsplat_cuda.so as gsplat.csrc skips that path entirely.
def _preload_gsplat():
    import importlib.machinery
    import importlib.util
    import os as _os
    import sys as _sys
    ext = _os.environ.get("TORCH_EXTENSIONS_DIR")
    so = _os.path.join(ext, "gsplat_cuda", "gsplat_cuda.so") if ext else ""
    if not so or not _os.path.exists(so):
        return
    try:
        import torch  # noqa: F401  (libtorch must be loaded before the extension)
        loader = importlib.machinery.ExtensionFileLoader("gsplat_cuda", so)
        spec = importlib.util.spec_from_loader("gsplat_cuda", loader, origin=so)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        _sys.modules["gsplat.csrc"] = mod
        print(f"[train] gsplat CUDA: using prebuilt {so} (no build step)", flush=True)
    except Exception as exc:  # fall back to gsplat's own JIT path
        _sys.modules.pop("gsplat.csrc", None)
        print(f"[train] gsplat CUDA: prebuilt module did not load ({exc}); gsplat will build it", flush=True)


_preload_gsplat()

_orig_load = torch.load


def _load(*args, **kwargs):
    kwargs.setdefault("weights_only", False)
    return _orig_load(*args, **kwargs)


torch.load = _load

from nerfstudio.scripts.exporter import ExportGaussianSplat  # noqa: E402

config = Path(sys.argv[1])
out = Path(sys.argv[2])
ExportGaussianSplat(load_config=config, output_dir=out).main()
print("EXPORT_DONE", flush=True)
'''


def export_splat(config: Path) -> Path:
    export_dir = SCRATCH / "export"
    export_dir.mkdir(parents=True, exist_ok=True)
    script = SCRATCH / "export_api.py"
    script.write_text(EXPORT_SNIPPET, encoding="utf-8")
    cmd = [sys.executable, str(script), str(config), str(export_dir)]
    log(" ".join(cmd))
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
    log(f"export exit {r.returncode}")
    log((r.stdout or "")[-500:])
    if r.returncode != 0 or "EXPORT_DONE" not in (r.stdout or ""):
        raise SystemExit(f"export failed:\n{(r.stderr or '')[-2000:]}")
    plys = sorted(export_dir.glob("*.ply"))
    if not plys:
        raise SystemExit("no ply exported")
    return plys[0]


def convert(ply: Path) -> None:
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    cmd = [sys.executable, "-m", "namma.cli", "splat-convert",
           str(ply), str(RUN / "splat" / "splat.splat"),
           "--max-gaussians", MAX_GAUSSIANS]
    # NM_SPLAT_CLEAN=1 removes needles, floaters and anything outside the room
    # before export. NM_CEILING: cut height in metres, or "auto" (default) to
    # find the ceiling layer in the scan and cut just above it.
    if os.environ.get("NM_SPLAT_CLEAN") == "1":
        cmd += ["--needle-ratio", "10", "--floater-sigma", "3"]
        nav = RUN / "nav" / "nav.json"
        if nav.exists():
            cmd += ["--nav", str(nav), "--ceiling", os.environ.get("NM_CEILING", "auto")]
    r = subprocess.run(cmd, cwd=CODE, env=env, capture_output=True, text=True, timeout=1800)
    log(f"splat-convert exit {r.returncode}")
    if r.returncode != 0:
        raise SystemExit(f"splat-convert failed:\n{(r.stderr or '')[-2000:]}")


# ---- prebuilt gsplat --------------------------------------------------------
# gsplat compiles its CUDA code the first time it runs (10-20 min on Kaggle with
# MAX_JOBS=1). The official pre-compiled wheels only cover older Python/torch
# combinations than Kaggle's image, so instead we keep our OWN prebuilt copy:
# after a run compiles it, the build folder is saved to out/gsplat_cache/, the
# local scripts upload it as the dataset <user>/namma-gsplat-cache, and later
# runs restore it before training. A fingerprint (Python, torch, CUDA, gsplat,
# GPU arch) guards it: if Kaggle updates its image, the cache is ignored and
# gsplat compiles as before (then a fresh cache is saved).
TORCH_EXT = SCRATCH / "torch_ext"
CACHE_META = "gsplat-cache.json"
CACHE_TAR = "gsplat-cache.tar.gz"


def gsplat_fingerprint() -> dict:
    code = ("import json, sys, importlib.metadata as m, torch;"
            "print(json.dumps({'python': sys.version.split()[0], 'torch': torch.__version__,"
            " 'cuda': torch.version.cuda, 'gsplat': m.version('gsplat'), 'arch': '7.5'}))")
    r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    try:
        return json.loads((r.stdout or "").strip().splitlines()[-1])
    except (ValueError, IndexError):
        return {}


def restore_gsplat_cache() -> bool:
    """Point torch's extension builds at TORCH_EXT and fill it from a matching cache."""
    os.environ["TORCH_EXTENSIONS_DIR"] = str(TORCH_EXT)
    TORCH_EXT.mkdir(parents=True, exist_ok=True)
    fp = gsplat_fingerprint()
    for meta in sorted(INPUT.rglob(CACHE_META)):
        try:
            saved = json.loads(meta.read_text(encoding="utf-8"))
        except ValueError:
            continue
        if not (fp and saved.get("fingerprint") == fp):
            log(f"[train] gsplat cache in {meta.parent} is for {saved.get('fingerprint')}, "
                f"this machine is {fp}; compiling instead")
            continue
        if _unpack_gsplat_cache(meta.parent):
            # Outputs must look newer than gsplat's freshly pip-installed
            # sources, or ninja decides to rebuild everything.
            now = time.time()
            for f in TORCH_EXT.rglob("*"):
                if f.is_file():
                    os.utime(f, (now, now))
            log(f"[train] prebuilt gsplat restored ({fp.get('gsplat')}, torch {fp.get('torch')}) "
                f"-- no CUDA compile this run")
            return True
        log(f"[train] gsplat cache in {meta.parent} matches but holds no gsplat_cuda build; "
            f"compiling instead")
    log("[train] no prebuilt gsplat for this machine yet: compiling once (10-20 min); "
        "it is saved for the next runs")
    return False


def _unpack_gsplat_cache(folder: Path) -> bool:
    """Fill TORCH_EXT from a cache dataset folder.

    Kaggle unpacks archives uploaded to a dataset, so the build can arrive as
    the .tar.gz file itself OR as an already extracted folder (sometimes named
    like the archive). Accept both: a tarball is extracted, an extracted
    gsplat_cuda/ folder (wherever it sits) is copied.
    """
    tar = folder / CACHE_TAR
    if tar.is_file():
        with tarfile.open(tar) as tf:
            try:
                tf.extractall(TORCH_EXT, filter="data")
            except TypeError:  # Python < 3.12
                tf.extractall(TORCH_EXT)
        return any(TORCH_EXT.rglob("gsplat_cuda*.so"))
    for so in sorted(folder.rglob("gsplat_cuda*.so")):
        dst = TORCH_EXT / so.parent.name
        shutil.copytree(so.parent, dst, dirs_exist_ok=True)
        return True
    return False


def save_gsplat_cache() -> None:
    if not any(TORCH_EXT.rglob("*.so")):
        return
    dst = OUT / "gsplat_cache"
    dst.mkdir(parents=True, exist_ok=True)
    with tarfile.open(dst / CACHE_TAR, "w:gz") as tf:
        tf.add(TORCH_EXT, arcname=".")
    (dst / CACHE_META).write_text(json.dumps({
        "fingerprint": gsplat_fingerprint(),
        "created": time.strftime("%Y-%m-%d %H:%M:%S"),
    }, indent=2), encoding="utf-8")
    log(f"[train] saved prebuilt gsplat for next runs: {(dst / CACHE_TAR).stat().st_size / 1e6:.1f} MB")


def collect() -> None:
    web = RUN / "web"
    if web.is_dir():
        dst = OUT / "web"
        dst.mkdir(exist_ok=True)
        for f in sorted(web.iterdir()):
            if f.is_file():
                shutil.copy2(f, dst / f.name)
    for rel in ("depth/scale.json", "depth/depth_report.json", "depth/map.npz",
                "capture_qa.json", "capture_qa.md", "metricize.json",
                "nav/nav.json", "nav/nav_report.json"):
        src = RUN / rel
        if src.exists():
            shutil.copy2(src, OUT / Path(rel).name)
    log(f"out: {sorted(p.name for p in OUT.iterdir())}")


def main() -> None:
    t0 = time.time()
    error = None
    ns_version = ""
    stage_errors: dict[str, str] = {}
    OUT.mkdir(parents=True, exist_ok=True)
    try:
        stage_code()
        stage_capture()
    except BaseException:  
        error = "capture staging failed"
        stage_errors["staging"] = traceback.format_exc()
        log("STAGING ERROR:\n" + stage_errors["staging"])
    if not error:
        
        
        
        try:
            ensure_transformers()
            run_stage(["depth", str(RUN)])
        except BaseException:
            stage_errors["depth"] = traceback.format_exc()
            log("DEPTH ERROR (training continues):\n" + stage_errors["depth"])
        try:
            cloud = RUN / "depth" / "map.npz"
            if cloud.exists():
                run_stage(["geometry", str(RUN), "--cloud", str(cloud), "--floor", FLOOR])
            else:
                log("no depth map; geometry falls back to the sparse cloud")
                run_stage(["geometry", str(RUN), "--floor", FLOOR])
        except BaseException:
            stage_errors["geometry"] = traceback.format_exc()
            log("GEOMETRY ERROR (training continues):\n" + stage_errors["geometry"])
        try:
            run_stage(["qa", str(RUN)])
        except BaseException:
            stage_errors["qa"] = traceback.format_exc()
            log("QA ERROR (training continues):\n" + stage_errors["qa"])
    metricized = False
    if not error:
        
        
        
        
        
        if (RUN / "depth" / "scale.json").exists():
            try:
                run_stage(["metricize", str(RUN)])
                metricized = True
            except BaseException:
                stage_errors["metricize"] = traceback.format_exc()
                log("METRICIZE ERROR (skipping training -- a splat trained in "
                    "SfM units would not match nav.json's metric align):\n"
                    + stage_errors["metricize"])
                error = "metricize failed"
        else:
            log("no depth scale; splat trains in SfM units (align covers that frame)")
    if not error:
        try:
            ns_version = ensure_nerfstudio()
            log(f"nerfstudio {ns_version}")
            check_cuda()
            had_cache = restore_gsplat_cache()
            config = train()
            if not had_cache:
                try:
                    save_gsplat_cache()
                except Exception:
                    log("saving the gsplat cache failed (training result unaffected):\n"
                        + traceback.format_exc())
            ply = export_splat(config)
            shutil.copy2(ply, OUT / "splat.ply")
            convert(ply)
        except BaseException:
            error = "splat stage failed"
            stage_errors["splat"] = traceback.format_exc()
            log("SPLAT ERROR:\n" + stage_errors["splat"])
            
            
            try:
                run_dirs = sorted(NS_OUT.glob("capture/splatfacto/*"))
                if run_dirs:
                    ns_dst = OUT / "ns"
                    ns_dst.mkdir(exist_ok=True)
                    cfg_file = run_dirs[-1] / "config.yml"
                    if cfg_file.exists():
                        shutil.copy2(cfg_file, ns_dst / "config.yml")
                    for ck in (run_dirs[-1] / "nerfstudio_models").glob("*.ckpt"):
                        shutil.copy2(ck, ns_dst / ck.name)
                    log(f"checkpoint preserved: {sorted(p.name for p in ns_dst.iterdir())}")
            except Exception:
                log("checkpoint preservation failed:\n" + traceback.format_exc())
    
    
    
    try:
        run_stage(["package", str(RUN)])
    except BaseException:
        stage_errors["package"] = traceback.format_exc()
        log("PACKAGE ERROR:\n" + stage_errors["package"])
        if not error:
            error = "package stage failed"
    try:
        collect()
    except Exception:
        log("collect failed:\n" + traceback.format_exc())
    report = {
        "kernel": "namma_splat",
        "nerfstudio": ns_version,
        "iterations": ITERS,
        "metricized": metricized,
        "elapsed_s": round(time.time() - t0, 1),
        "status": error or "ok",
        "errors": stage_errors,
        "out": sorted(p.name for p in OUT.iterdir()),
    }
    (OUT / "train_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    log("done")


if __name__ == "__main__":
    main()
