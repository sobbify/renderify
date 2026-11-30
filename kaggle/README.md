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
| `-Features disk_lightglue` | Learned SfM features |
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

Kaggle can't continue a notebook from the middle (every run starts on a fresh machine). So if the GPU notebook itself failed, that one stage runs again from its start, but frames and SfM are still skipped.
