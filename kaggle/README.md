# KAGGLE RUNBOOK

Kaggle is the execution surface for expensive reconstruction work. This directory contains the code/config push helpers and output fetch helpers.

## Operating rule

The local machine edits and reviews. Kaggle runs SfM, depth, splat training, and packaging. Never treat an unverified output as a release bundle. Fetch the artifact, inspect its metadata and QA result, then stage it under `test/<capture>/web/`.

Read the PowerShell helpers before use. They assume the Kaggle CLI is already authenticated and that the dataset/kernel names are configured for the current sobmachine workspace.

## Your Kaggle account

The helpers use the Kaggle account `harshitbery` by default. To use a different account, set it in `kaggle/config.local.ps1`, which git ignores:

```powershell
$script:NammaUser = "your-kaggle-name"
```

You can also set the `NAMMA_KAGGLE_USER` environment variable instead. `push_video.ps1` names every dataset and notebook it creates after this user.

## Per-run reconstruction options

`push_video.ps1` accepts four options and writes them into the notebooks it uploads:

| Option | Effect |
|---|---|
| `-Features disk_lightglue` | Learned SfM features. The first (frames + SfM) notebook then gets a GPU too, because this matching is GPU code and takes hours on a CPU |
| `-Floor lowest` | Ignores beds and tables when finding the floor |
| `-CleanSplat` | Removes splat spikes and floaters |
| `-Ceiling <m>` or `-Ceiling auto` | Cut height above the floor for `-CleanSplat`. Default `auto`: found from the scan, just above the real ceiling |

See [`../docs/reconstruction-options.md`](../docs/reconstruction-options.md).

## Resuming a run that stopped

If `push_video.ps1` stops part-way (an error, a closed window, a timeout), you don't have to start again. Run:

```powershell
powershell -ExecutionPolicy Bypass -File kaggle\tools\resume_video.ps1 -Name home -DryRun   # shows what it will do
powershell -ExecutionPolicy Bypass -File kaggle\tools\resume_video.ps1 -Name home -Floor lowest -CleanSplat
```

Use the same `-Name` you gave `push_video.ps1`. The script checks what already exists and runs only what's missing:

| Already done | What resume does |
|---|---|
| Frames and SfM outputs are in `kaggle\out\namma_pipeline_<name>\out\` | Doesn't run them again |
| Capture dataset was uploaded from those same outputs | Doesn't upload again |
| GPU notebook is still running | Waits for it and downloads the result |
| GPU notebook has finished | Just downloads the result |

`-From fetch|capture|splat` forces a starting point.

If the GPU notebook sits in **Queued** for a long time, press Ctrl+C and run the same command with `-Repush`. This deletes the stuck notebook on Kaggle and pushes it again.

Both `push_video.ps1` and `resume_video.ps1` now ask for **2× Tesla T4** GPUs by default (`-Gpu t4`). Before, Kaggle's default GPU pool could queue for hours. Use `-Gpu p100` or `-Gpu any` to choose differently.

## Training speed and progress

Splat training is the slow part of a run. Two options control it:

| Option | Default | Effect |
|---|---|---|
| `-Resolution` | `0.5` | Trains on frames scaled to half width and height, about 4× fewer pixels per step. `1.0` uses full frames. |
| `-Iterations` | `25000` | Number of training steps. Fewer is faster but softer. |

While the script waits, it prints the notebook's progress as it happens, for example:

```
  kaggle | [train] start: 25000 steps, 42 images at 800x1422 (res scale 0.5), GPU Tesla T4
  kaggle | [train] step 250/25000 (1%): 0.180 s/step now, 0.190 avg, elapsed 0.8 min, ETA 74.3 min, 312,450 gaussians
```

A progress line appears every 250 steps. The full trainer output is saved as `train_stdout.log` with the downloaded results. Live lines need Kaggle CLI 2.x (`pip install --upgrade kaggle`); with an older CLI you only see them once the run finishes.

To restart a running GPU notebook with different settings, run `resume_video.ps1 ... -Repush -Resolution 0.5 -Iterations 15000`.

Kaggle can't continue a notebook from the middle (every run starts on a fresh machine). So if the GPU notebook itself failed, that one stage runs again from its start, but frames and SfM are still skipped.

## Prebuilt gsplat (skips the 10–20 minute compile)

Splat training uses gsplat, which compiles its GPU code the first time it runs. Every Kaggle run starts on a fresh machine, so that compile would happen each time. gsplat's official pre-compiled packages only cover older Python and PyTorch versions than Kaggle uses, so the pipeline builds its own instead:

1. **First GPU run:** gsplat compiles as usual. The GPU notebook then saves the result as `out\gsplat_cache\`.
2. **Upload:** after downloading the results, `push_video.ps1` / `resume_video.ps1` upload it as your dataset `<user>/namma-gsplat-cache`. The window prints `gsplat   prebuilt cache uploaded`.
3. **Every later GPU run:** the notebook attaches that dataset and restores the build before training. The log says `[train] prebuilt gsplat restored`, and `[train] first step after …` shows how long setup took.

The cache is labelled with the Python, PyTorch, CUDA and gsplat versions it was built for. If Kaggle updates its software, the cache no longer matches: gsplat compiles once more and a fresh cache replaces the old one. Nothing breaks either way. To force a rebuild, delete the `namma-gsplat-cache` dataset on kaggle.com.

## Re-running the same video

`push_video.ps1 ... -ReuseVideo` skips uploading the video again if its Kaggle dataset already exists. Use it to retry the same capture with different options.

