"""namma CLI -- one entry point for every pipeline stage.

Usage (from the pipeline/ directory):
    python -m namma.cli frames <video> runs/<capture> --stride 12
"""

from __future__ import annotations

import argparse
from pathlib import Path

from . import depth, frames, geometry, metricize, package, qa, sfm, splat_convert
from . import anchors, motion, pois


def main() -> None:
    parser = argparse.ArgumentParser(prog="namma", description="Namma Space reconstruction pipeline")
    sub = parser.add_subparsers(dest="stage", required=True)

    f = sub.add_parser("frames", help="extract picked frames from a phone video")
    f.add_argument("video", type=Path, help="input video file")
    f.add_argument("out_dir", type=Path, help="capture working dir (frames land in <out_dir>/frames)")
    f.add_argument("--stride", type=int, default=6, help="window size in source frames (default 6)")
    f.add_argument("--target-rate", type=float, default=None,
                   help="compute stride for this many kept frames per second (fps-aware)")
    f.add_argument("--max-width", type=int, default=0, help="downscale kept frames to this width (0 = native)")
    f.add_argument("--max-seconds", type=float, default=None, help="stop after this many seconds")
    f.add_argument("--start", type=float, default=0.0, help="skip this many seconds at the start")
    f.add_argument("--jpeg-quality", type=int, default=95)

    s = sub.add_parser("sfm", help="sparse reconstruction (structure from motion)")
    s.add_argument("capture_dir", type=Path, help="capture working dir (must contain frames/)")
    s.add_argument("--matcher", choices=["auto", "exhaustive", "sequential"], default="auto")
    s.add_argument("--exhaustive-max", type=int, default=sfm.EXHAUSTIVE_MAX_IMAGES)

    g = sub.add_parser("geometry", help="floor plane, gravity align, walkable costmap")
    g.add_argument("capture_dir", type=Path, help="capture working dir (must contain sfm/)")
    g.add_argument("--cloud", type=Path, default=None,
                   help="point cloud (.ply/.npz); default: sfm/sparse.ply")

    sc = sub.add_parser("splat-convert", help="3DGS .ply -> web .splat")
    sc.add_argument("ply", type=Path, help="input gaussian PLY")
    sc.add_argument("out", type=Path, help="output .splat file")
    sc.add_argument("--max-gaussians", type=int, default=0,
                    help="prune to this many gaussians (0 = keep all above alpha floor)")

    q = sub.add_parser("qa", help="capture QA report (never blocks, always reports)")
    q.add_argument("capture_dir", type=Path, help="capture working dir")

    d = sub.add_parser("depth", help="metric depth fusion -> dense map.npz (GPU recommended)")
    d.add_argument("capture_dir", type=Path, help="capture working dir (must contain sfm/)")

    mz = sub.add_parser("metricize", help="scale transforms.json + sparse.ply to meters (depth scale)")
    mz.add_argument("capture_dir", type=Path, help="capture working dir (must contain depth/scale.json)")

    pk = sub.add_parser("package", help="assemble the web artifact bundle (<capture>/web/)")
    pk.add_argument("capture_dir", type=Path, help="capture working dir")

    po = sub.add_parser("pois", help="validate points of interest -> pois.json (search + navigation)")
    po.add_argument("target", type=Path, help="capture working dir or a web bundle dir with nav.json")
    po.add_argument("seed", type=Path, help="pois seed (.json list / viewer export, or .csv)")

    an = sub.add_parser("anchors", help="QR anchor signs for AR wayfinding -> anchors.json + print sheet")
    an.add_argument("target", type=Path, help="capture working dir or a web bundle dir with nav.json")
    an.add_argument("--seed", type=Path, default=None, help="hand-placed anchors (.json)")
    an.add_argument("--auto", type=int, default=4, help="evenly spaced anchors along the walk (default 4)")
    an.add_argument("--base-url", default=None,
                    help="viewer URL to encode in the QR codes (e.g. the GitHub Pages site)")

    mo = sub.add_parser("motion", help="fast-motion QA: soft-frame runs + optional gyro log")
    mo.add_argument("capture_dir", type=Path, help="capture working dir (uses frames_meta.json)")
    mo.add_argument("--gyro", type=Path, default=None, help="gyroscope CSV from a sensor logger app")

    args = parser.parse_args()

    if args.stage == "frames":
        frames.extract_frames(
            args.video,
            args.out_dir,
            stride=args.stride,
            target_rate_hz=args.target_rate,
            max_width=args.max_width,
            max_seconds=args.max_seconds,
            start_s=args.start,
            jpeg_quality=args.jpeg_quality,
        )
    elif args.stage == "sfm":
        sfm.run_sfm(
            args.capture_dir,
            matcher=args.matcher,
            exhaustive_max=args.exhaustive_max,
        )
    elif args.stage == "geometry":
        geometry.run_geometry(args.capture_dir, cloud_path=args.cloud)
    elif args.stage == "splat-convert":
        splat_convert.convert_splat(args.ply, args.out,
                                    max_gaussians=args.max_gaussians)
    elif args.stage == "qa":
        checks = qa.run_qa(args.capture_dir)
        qa.write_qa(args.capture_dir, checks)
    elif args.stage == "depth":
        depth.run_depth(args.capture_dir)
    elif args.stage == "metricize":
        metricize.run_metricize(args.capture_dir)
    elif args.stage == "package":
        package.run_package(args.capture_dir)
    elif args.stage == "pois":
        pois.run_pois(args.target, args.seed)
    elif args.stage == "anchors":
        anchors.run_anchors(args.target, seed=args.seed, count=args.auto, base_url=args.base_url)
    elif args.stage == "motion":
        motion.run_motion(args.capture_dir, gyro=args.gyro)


if __name__ == "__main__":
    main()
