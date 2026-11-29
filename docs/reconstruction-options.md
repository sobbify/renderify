# RECONSTRUCTION OPTIONS

These switches make captures of real homes hold together better. Every one is **off by default**, so existing runs reproduce exactly. Turn them on per capture with the stage flags below, or per Kaggle run with `push_video.ps1` options:

```powershell
powershell -File kaggle\tools\push_video.ps1 -Video D:\home.mp4 -Name home -Splat -Watch `
    -Features disk_lightglue -Floor lowest -CleanSplat -Ceiling 2.6
```

Kaggle script notebooks don't receive environment variables from your machine. `push_video.ps1` therefore writes the chosen settings into the staged copy of each notebook, replacing the `# @@NM_SETTINGS@@` marker. The script prints the settings it used (`settings NM_FEATURES=…`) before uploading. Notebooks pushed any other way keep the defaults.

| Problem you see | Switch | Stage |
|---|---|---|
| The walk splits into several small models; rooms with plain walls don't register | `sfm --features disk_lightglue` | sfm |
| The map floats about half a metre up and the bedroom floor shows as blocked | `geometry --floor lowest` | geometry |
| Bright spikes streak across the room; blobs hang in mid-air; a "world" shows outside the window | `splat-convert --needle-ratio 10 --floater-sigma 3 --nav nav.json --ceiling 2.7` | splat-convert |
| You need a commercially licensed depth model | `depth --model small` | depth |

## Learned features: DISK + LightGlue

```bash
python -m namma.cli sfm runs/home --features disk_lightglue          # GPU if available
python -m namma.cli sfm runs/home --features disk_lightglue --window 8 --max-keypoints 2048
```

- **DISK keypoints** replace SIFT. Up to `--max-keypoints` per image, computed on a copy resized so the longest side is 1024 px.
- **LightGlue matching** runs on an O(n log n) pair list instead of every pair:
  - each frame against the next `--window` frames;
  - each frame against frames at log-spaced offsets beyond the window (2×, 4×, 8× the window, and so on), so the mapper can close loops when the walk comes back to a room.
- **COLMAP's geometric verification** then filters those matches, and the unchanged incremental mapper and every later stage run as before.

Practical details:

- The shared single camera is set up exactly as on the SIFT path.
- `sfm_report.json` records which path ran and how many pairs matched.
- It needs `torch` and `kornia` (Apache-2.0). The weights download on first use.
- On Kaggle (`-Features disk_lightglue`), the pipeline notebook installs kornia if it's missing.

Check run (CPU, synthetic ray-cast room, 60 frames, 640×480):

| Features | Registered | 3D points | Median error | Time |
|---|---|---|---|---|
| SIFT, exhaustive | 60/60 | 7,996 | 0.62 px | 105 s |
| DISK + LightGlue (1,024 keypoints, window 6) | 60/60 | 8,482 | 1.08 px | 284 s on CPU |

The synthetic room has rich texture, so both methods register every frame there. The benefit shows on real low-texture and blurred footage. Compare on your own capture: `registered_fraction` and `models_found` in `sfm_report.json` tell the story. On a GPU the learned path is a fraction of the CPU time above.

## Floor rule: `--floor lowest`

The default rule picks the horizontal plane with the most points. In a sparse bedroom scan, a large bed or table can win, which lifts the whole map and marks the real floor unwalkable.

`--floor lowest` works differently:

1. It peels horizontal planes off the cloud one at a time (sequential RANSAC).
2. It keeps the ones that are well supported (at least 20 % of the strongest) and plausibly below the cameras.
3. It picks the **lowest** of them.

`nav_report.json` says how many higher surfaces were ignored. On Kaggle, `-Floor lowest` applies to both notebooks, including the GPU one that rebuilds the nav map from the dense depth cloud. That rebuilt map is the one that ships.

## Splat clean-up

```bash
python -m namma.cli splat-convert splat.ply web/splat.splat \
    --needle-ratio 10 --floater-sigma 3 --nav runs/home/nav/nav.json --ceiling 2.7
```

| Rule | Removes | Test |
|---|---|---|
| needles | long thin gaussians that streak when seen side-on | longest axis ÷ middle axis > `--needle-ratio` |
| floaters | isolated blobs in mid-air | mean distance to the 16 nearest neighbours > mean + `--floater-sigma` × std |
| outside | anything under the floor, above `--ceiling`, or more than 0.5 m off the nav grid | evaluated in the nav frame via `nav.json`'s `align` |

The rules run in that order, and each count in `splat_convert_report.json` (`dropped_needles`, `dropped_floaters`, `dropped_outside`) only includes what the earlier rules left, so the numbers add up. On Kaggle, use `-CleanSplat`, plus `-Ceiling <metres>` if the ceiling isn't 2.7 m.

## Depth model and licences

`depth --model small|base|large`, or set `NAMMA_DEPTH_MODEL`. The default remains `large`, as before.

| Checkpoint | Licence |
|---|---|
| Depth-Anything-V2-Metric-Indoor-**Small**-hf | Apache-2.0 |
| Depth-Anything-V2-Metric-Indoor-Base-hf | CC-BY-NC-4.0 (non-commercial) |
| Depth-Anything-V2-Metric-Indoor-Large-hf | CC-BY-NC-4.0 (non-commercial) |

Use `small` for anything commercial. `depth_report.json` records which model ran.

## Licence matrix of the main dependencies

| Component | Licence |
|---|---|
| pycolmap / COLMAP | BSD-3-Clause |
| DISK weights and code (via kornia) | Apache-2.0 |
| LightGlue (via kornia) | Apache-2.0 |
| kornia | Apache-2.0 |
| PyTorch | BSD-3-Clause |
| transformers | Apache-2.0 |
| OpenCV, NumPy, SciPy, Pillow | Apache-2.0 / BSD / HPND |
| three.js | MIT |
| @mkkellogg/gaussian-splats-3d | MIT |

Check each upstream before you redistribute. Licences can change between releases.
