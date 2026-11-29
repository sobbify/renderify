# RECONSTRUCTION PIPELINE

The pipeline is the measurement side of anti-gravity. It converts a walkthrough into artifacts the web viewer can load without a server.

## Sequence

1. Select stable frames from the source video.
2. Run structure-from-motion and retain camera registration metrics.
3. Fuse metric indoor depth and align scale/gravity.
4. Derive a 2.5D occupancy grid and walkable outline.
5. Train or convert a Gaussian representation when the run budget allows.
6. Package navigation, point data, splat data, metadata, and QA.

Optional wayfinding stages slot in before packaging:

- `pois` checks named points of interest against the walkable grid and writes reachable standing spots.
- `anchors` places printable QR signs for the AR preview.
- `motion` flags soft-frame runs and fast turns from a gyroscope log, which `qa` then reports.

See [`../docs/wayfinding.md`](../docs/wayfinding.md).

Opt-in quality switches are covered in [`../docs/reconstruction-options.md`](../docs/reconstruction-options.md):

- `sfm --features disk_lightglue`
- `geometry --floor lowest`
- `splat-convert --needle-ratio/--floater-sigma/--nav/--ceiling`
- `depth --model small`

All stages are designed to be inspectable. A failed QA gate is recorded rather than hidden behind a green UI status. Heavy jobs should run through the Kaggle helpers in `kaggle/`.

## Local checks

Install the pinned requirements from `requirements.txt`, then run `pytest pipeline/tests`. The test suite covers geometry alignment, metricization, lazy imports, PLY round trips, and splat conversion contracts, plus the wayfinding stages (grid reachability, POI validation, anchors, motion QA, packaging).

The pipeline code is MIT licensed and maintained under the sobmachine project identity.
