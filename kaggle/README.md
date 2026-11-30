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
