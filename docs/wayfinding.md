# WAYFINDING

anti-gravity's viewer lets you walk a captured space. Wayfinding turns that into "where is X, and how do I get there": named points, typo-tolerant search, routes that avoid walls and sandbox props, turn-by-turn directions, and an AR preview on a phone. It's a static site like the rest of the viewer: no server, no accounts, nothing to install.

## In the viewer

| Key / action | What happens |
|---|---|
| `/` or `Ctrl/Cmd+K` | Opens **FIND**: searches names, aliases, categories, rooms and descriptions. Typos, partial words and words found mid-name all match. Results are ranked by match quality, then by distance from you. |
| `↑` `↓` `Enter` | Opens the selected point's card. `Shift+Enter` starts navigating to it right away. |
| Click a 3D label or a map pip | Opens that point's card. The camera stays where it is. |
| `J` / **JUMP HERE** | Flies you to a free spot about a metre from the point, facing it. |
| `N` / **NAVIGATE** | Draws a route on the floor and the plan, and shows live directions: *TURN LEFT IN 3.5 M · BY FRIDGE*, the distance left, an ETA and an arrow relative to where you're looking. |
| `X` / **END** | Ends navigation. |
| `F` / **AUTO** | Auto-walk: the walker follows the route by itself (pure pursuit). It turns at a bounded rate and slows into corners, sliding along walls like normal walking. Any move key hands control back. |
| Click an empty spot on the plan | Drops a pin and routes there. |
| `E` / **TAG** | Tags a new point where the reticle meets the floor (or 1.5 m ahead). Tagged points are saved in this browser and drawn in blue. |
| **EXPORT JSON** (in FIND) | Downloads every point, shipped and tagged, as a `pois.json` you can feed to `namma pois`. |
| `V` / **AR** | Opens the AR preview (below). |

Navigation keeps up with you as you walk:

- Progress only moves forward, so standing at a corner doesn't make the instruction flicker.
- If you stray more than about a metre (or 1.5 grid cells on coarse grids), the route is replanned from where you are.
- Arrival is detected within about 0.7 m of the goal.
- Adding, moving or clearing a sandbox prop replans the active route straight away. A barrier across a corridor visibly pushes the route around it. If no gap is left, the viewer reports *ROUTE BLOCKED*.
- The sandbox's own **ROUTE TO END** and wayfinding take turns on the route line. Whichever one starts last owns it.

### Plan: top view or grid

By default the plan shows the scan seen from above. Every point below roughly eye height (camera height + 0.35 m, capped at 2.1 m) is drawn into a height buffer, so table tops sit over the floor and walls show as outlines. The ceiling is cut away, and surfaces are shaded by height so even an uncoloured scan reads as relief.

The **TOP VIEW / GRID** button on the plan header switches back to the walkable occupancy grid. `?plan=grid` starts in grid mode.

### Spaces

When the site hosts more than one capture, the toolbar shows a picker that reloads the viewer on another space. The Pages workflow writes the list it reads, `artifacts/examples.json`. Locally, `python tools/activate_capture.py <bundle> --label "…"` stages a bundle and rewrites that list.

Labels are drawn on top of the scene so they're never hidden inside the splat. To stop them piling up, only the nearest non-overlapping labels within 14 m are shown, and the selected point always shows.

### Deep links

| Parameter | Effect |
|---|---|
| `?poi=<id>` | Opens that point's card. **COPY LINK** on any card makes one of these. |
| `?nav=<id>` | Starts navigating to that point on load. |
| `?q=<text>` | Opens FIND with the query filled in. |
| `?anchor=<id>` | Puts the walker at that anchor sign's pose (how printed QR codes open the viewer). |

These combine with the existing switches, e.g. `?capture=eyefultower-apartment&sandbox=1&nav=south-west-nook`.

## AR preview

A phone doesn't know where it is inside the twin, so it uses printed **anchor signs**: QR codes whose position and facing direction on the plan are known.

1. **Scan a sign.** The walker snaps to the sign's pose. With no QR support, pick the sign from the list and press **LOCK HERE**.
2. **Turn.** The phone's orientation turns the walker, measured relative to the reading at lock time, so the compass needs no calibration.
3. **Walk.** A step detector moves the walker about 0.68 m per step along your heading, sliding along walls on the costmap.
4. **Scan the next sign.** Accumulated drift resets to zero.

The overlay shows the camera feed, a floor arrow pointing at a spot about 1.5 m ahead on the route, and the current instruction. It's a *preview*: positions between signs are dead-reckoned, and the status bar always says how long ago and how many steps since the last lock.

Browser support:

- QR scanning uses the `BarcodeDetector` API (Chrome on Android, recent desktop Chrome).
- Elsewhere the camera still shows and you lock to a sign by hand.
- Without a camera, the overlay runs as a plain preview.

Because each QR code can hold a normal viewer link (`--base-url`), any phone camera app opens the viewer already standing at that sign.

## Pipeline stages

```bash
cd pipeline

# Points of interest: JSON list, the viewer's EXPORT JSON, or CSV
python -m namma.cli pois runs/home  seeds/home_pois.json

# Anchor signs: evenly spread along the walk, or hand-placed with --seed
python -m namma.cli anchors runs/home --auto 4 --base-url https://<owner>.github.io/<repo>/

# Fast-motion QA: runs of soft frames, plus an optional gyroscope CSV
python -m namma.cli motion runs/home --gyro sensors/gyro.csv

python -m namma.cli qa runs/home        # now includes the motion checks
python -m namma.cli package runs/home   # copies pois.json / anchors.json / anchors.html into web/
```

`pois` and `anchors` also accept a web bundle directly (any folder with `nav.json` in it) and write next to it. That's how the committed sample was made:

```bash
python -m namma.cli pois ../web/public/artifacts/eyefultower-apartment samples/eyefultower-apartment/pois_seed.json
python -m namma.cli anchors ../web/public/artifacts/eyefultower-apartment --auto 3 --base-url https://sobbify.github.io/renderify/
```

### `pois`

Each entry needs a `name` and a location:

- `"position": [x, y]` in nav metres. Read it off the plan, or tag the point in the viewer and export.
- Or `"frame": i` (a trajectory index), optionally with `"ahead_m": 1.0` to move it that far along the walking direction.

Optional fields: `category` (`room`, `furniture`, `appliance`, `storage`, `fixture`, `exit`, `service`, `other`), `aliases`, `room`, `description`, `height` (label height in metres), and `view.at` / `view.heading` to pin the jump pose by hand.

The stage checks every entry against the same grid the viewer uses (walked path carved, unknown cells blocked):

| Check | Result |
|---|---|
| Missing name or location | **error**: the entry is dropped |
| Outside the scanned grid | warning |
| Unknown category | warning: changed to `other` |
| Duplicate id | warning: renamed `-2`, `-3`… |
| Duplicate name | warning |
| No reachable floor within 2.5 m | warning |

For every point it writes `view.at`: a standing spot 0.7–2.5 m away that is **reachable from the walked path**, preferring the closest one. This makes JUMP and NAVIGATE deterministic, and they never land you in a sealed pocket of the grid. `pois_report.json` lists every warning.

CSV columns: `name,category,x,y[,room][,aliases][,description][,height]`, with aliases separated by `|`.

### `anchors`

| Option | What it does |
|---|---|
| `--auto N` | Spreads N signs along the walked path, skipping the first and last 8 %. The reader faces the walking direction. |
| `--seed file.json` | Places signs by hand: `{"anchors": [{"id", "label", "position": [x, y], "heading_deg"}]}`. |

Output:

- `anchors.json`: each sign's id, label, position, heading in radians, and QR payload.
- `anchors.html`: a print sheet with one card per sign, the QR code, and where to stand and which way to face when taping it up.

QR images need `pip install qrcode`. Without it, the sheet prints the payload text instead.

Each sign is checked:

| Check | Result |
|---|---|
| Not reachable on foot | warning |
| Closer than 2 m to another sign | warning |
| Malformed entry | dropped |

### `motion`

Finds the parts of the walk that were taken too fast.

- **Soft-frame runs:** three or more consecutive kept frames sharper than only 0.45× the capture's median. This uses `frames_meta.json`, so it costs nothing extra.
- **Turn rate:** from a gyroscope CSV exported by any sensor-logger app. Time is detected as seconds, milliseconds or nanoseconds, and rate as rad/s or deg/s. It reports the share of the walk turning faster than about 80°/s and the worst spans with their timestamps.

`qa` picks the result up as `soft_frame_runs` and `turn_rate` checks:

| Check | PASS | WARN | FAIL |
|---|---|---|---|
| `soft_frame_runs` | 0 runs | 1–2 runs | 3+ runs |
| `turn_rate` | under 3 % of the walk | 3–10 % | over 10 % |

## File formats

`pois.json`:

```json
{ "version": 1, "capture": "home",
  "pois": [ { "id": "fridge", "name": "Fridge", "category": "appliance",
              "aliases": ["refrigerator"], "room": "Kitchen", "description": "",
              "position": [4.1, 0.6], "height": 1.2,
              "view": { "at": [3.2, 0.9] } } ] }
```

`anchors.json`:

```json
{ "version": 1, "capture": "home",
  "anchors": [ { "id": "a1", "label": "Anchor 1", "position": [-4.0, 2.14],
                 "heading": -1.5708,
                 "payload": "https://<site>/?capture=home&anchor=a1" } ] }
```

Positions are nav-frame metres: x and y on the floor, z up, the same frame as `nav.json`. Headings are radians, 0 = +x, counter-clockwise.

## Code map

| File | Role |
|---|---|
| `web/src/pois.ts` | POI parsing, text normalisation, bounded edit distance, inverted index, spatial hash |
| `web/src/guidance.ts` | String pulling, RDP simplification, turn classification, instructions, route tracker |
| `web/src/poi-markers.ts` | 3D labels, masts, floor rings, decluttering, picking |
| `web/src/wayfinding.ts` | FIND palette, cards, jump, navigate, tagging, deep links, plan clicks |
| `web/src/ar.ts` | Anchor parsing, QR payload matching, orientation, step detector, AR overlay |
| `pipeline/namma/navgrid.py` | Reads `nav.json` exactly like the viewer, plus reachability |
| `pipeline/namma/pois.py`, `anchors.py`, `motion.py` | The three stages above |

Tests: `cd web && npm test` (vitest) and `pytest` from the repository root.

End-to-end check:

1. Install Playwright: `npm i -D playwright && npx playwright install chromium`.
2. Build and serve the viewer: `npm run build && npx vite preview --port 4173`.
3. Run `npm run e2e -- --url http://127.0.0.1:4173/ --seconds 6 --min-fps 20`.

The check loads every space and measures frames per second. It fails on any page or console error, and smoke-tests search → navigate. Results go to `web/e2e-out/report.json` with screenshots.
