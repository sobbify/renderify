/**
 * Turn-by-turn guidance on top of a grid path.
 *
 * The router returns a dense list of cell centres. That is right for drawing a
 * line on the floor, but useless for spoken-style directions ("left in 3 m").
 * This module:
 *
 *   1. shortens the polyline with line-of-sight shortcuts (string pulling),
 *   2. merges nearly-collinear corners (Ramer–Douglas–Peucker),
 *   3. classifies each remaining corner by its signed turn angle,
 *   4. names the corner after the closest landmark, if one is near,
 *   5. tracks a walker along the route: progress, next step, off-route, arrival.
 *
 * Coordinates are the nav frame: x/y on the floor, z up, so a positive
 * (counter-clockwise) heading change is a LEFT turn.
 *
 * DOM-free; unit tested in Node.
 */

export type Pt = [number, number];

export type TurnKind =
  | 'depart' | 'straight'
  | 'slight-left' | 'left' | 'sharp-left'
  | 'slight-right' | 'right' | 'sharp-right'
  | 'u-turn' | 'arrive';

export interface Step {
  kind: TurnKind;
  /** Where the manoeuvre happens. */
  at: Pt;
  /** Arc length from route start to `at`, metres. */
  along: number;
  /** Signed heading change in degrees (+ = left). 0 for depart / arrive. */
  angleDeg: number;
  landmark?: string;
  text: string;
}

export interface Route {
  /** Simplified polyline the guidance refers to. */
  path: Pt[];
  /** Cumulative arc length at each vertex of `path`. */
  cumulative: number[];
  length: number;
  steps: Step[];
  destination: string;
}

/** Typical indoor walking pace; used for ETAs. */
export const WALK_SPEED_MPS = 1.2;

/* --------------------------------------------------------------- geometry */

export function pathLength(path: Pt[]): number {
  let m = 0;
  for (let i = 1; i < path.length; i++) m += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
  return m;
}

function cumulativeLengths(path: Pt[]): number[] {
  const out = [0];
  for (let i = 1; i < path.length; i++) {
    out.push(out[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  }
  return out;
}

function perpendicularDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Ramer–Douglas–Peucker, iterative (no recursion depth issues on long routes). */
export function simplifyRdp(path: Pt[], epsilon: number): Pt[] {
  if (path.length <= 2) return path.slice();
  const keep = new Uint8Array(path.length);
  keep[0] = keep[path.length - 1] = 1;
  const stack: [number, number][] = [[0, path.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    let maxD = -1, idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = perpendicularDistance(path[i], path[s], path[e]);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (idx > 0 && maxD > epsilon) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return path.filter((_, i) => keep[i]);
}

/**
 * Greedy line-of-sight shortening: from each anchor, jump to the furthest
 * later vertex that is still visible. `clear(a, b)` decides visibility.
 */
export function stringPull(path: Pt[], clear: (a: Pt, b: Pt) => boolean): Pt[] {
  if (path.length <= 2) return path.slice();
  const out: Pt[] = [path[0]];
  let i = 0;
  while (i < path.length - 1) {
    let j = path.length - 1;
    while (j > i + 1 && !clear(path[i], path[j])) j--;
    out.push(path[j]);
    i = j;
  }
  return out;
}

/** Sample a segment every `step` metres and ask `blocked` about each sample. */
export function segmentClear(a: Pt, b: Pt, blocked: (x: number, y: number) => boolean, step: number): boolean {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.max(1, Math.ceil(len / step));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    if (blocked(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return false;
  }
  return true;
}

function heading(a: Pt, b: Pt): number {
  return Math.atan2(b[1] - a[1], b[0] - a[0]);
}

/** Wrap an angle to (-π, π]. */
export function wrapAngle(a: number): number {
  let r = (a + Math.PI) % (2 * Math.PI);
  if (r < 0) r += 2 * Math.PI;
  return r === 0 ? Math.PI : r - Math.PI;
}

export function classifyTurn(deg: number): TurnKind {
  const a = Math.abs(deg);
  if (a < 25) return 'straight';
  if (a >= 160) return 'u-turn';
  const side = deg > 0 ? 'left' : 'right';
  if (a < 55) return `slight-${side}` as TurnKind;
  if (a < 120) return side;
  return `sharp-${side}` as TurnKind;
}

/* ----------------------------------------------------------------- words */

export function formatDistance(m: number): string {
  if (!Number.isFinite(m)) return '—';
  if (m < 1) return `${Math.max(0, Math.round(m * 10) / 10).toFixed(1)} M`;
  if (m < 10) return `${(Math.round(m * 2) / 2).toFixed(1)} M`;
  return `${Math.round(m)} M`;
}

export function formatEta(m: number, speed = WALK_SPEED_MPS): string {
  const s = Math.round(m / speed);
  if (s < 60) return `${Math.max(1, s)} S`;
  const min = Math.floor(s / 60), rem = s % 60;
  return rem ? `${min} MIN ${rem} S` : `${min} MIN`;
}

const VERB: Record<TurnKind, string> = {
  depart: 'HEAD OUT',
  straight: 'CARRY ON',
  'slight-left': 'BEAR LEFT',
  left: 'TURN LEFT',
  'sharp-left': 'HARD LEFT',
  'slight-right': 'BEAR RIGHT',
  right: 'TURN RIGHT',
  'sharp-right': 'HARD RIGHT',
  'u-turn': 'DOUBLE BACK',
  arrive: 'ARRIVE',
};

export function stepText(step: Pick<Step, 'kind' | 'landmark'>, destination: string): string {
  if (step.kind === 'arrive') return `ARRIVE · ${destination.toUpperCase()}`;
  const by = step.landmark ? ` · BY ${step.landmark.toUpperCase()}` : '';
  return `${VERB[step.kind]}${by}`;
}

/** One-line instruction for the current position: "TURN LEFT IN 3.5 M · BY SOFA". */
export function liveInstruction(step: Step, metresAway: number, destination: string): string {
  if (step.kind === 'arrive') {
    return metresAway < 0.5 ? `ARRIVED · ${destination.toUpperCase()}` : `${destination.toUpperCase()} IN ${formatDistance(metresAway)}`;
  }
  if (step.kind === 'depart') return stepText(step, destination);
  const by = step.landmark ? ` · BY ${step.landmark.toUpperCase()}` : '';
  return `${VERB[step.kind]} IN ${formatDistance(metresAway)}${by}`;
}

/* ------------------------------------------------------------ build route */

export interface BuildOptions {
  /** Merge tolerance for RDP, metres. */
  epsilon?: number;
  /** Corners gentler than this are dropped from the step list, degrees. */
  minTurnDeg?: number;
  /** Optional visibility test used to shorten the grid path first. */
  clear?: (a: Pt, b: Pt) => boolean;
  /** Name a nearby landmark for a corner, or null. */
  landmark?: (at: Pt) => string | null;
  destination?: string;
}

export function buildRoute(raw: Pt[], opts: BuildOptions = {}): Route {
  const destination = opts.destination ?? 'destination';
  let path = raw.length > 2 && opts.clear ? stringPull(raw, opts.clear) : raw.slice();
  path = simplifyRdp(path, opts.epsilon ?? 0.25);
  const cumulative = cumulativeLengths(path);
  const length = cumulative[cumulative.length - 1] ?? 0;
  const minTurn = opts.minTurnDeg ?? 25;
  const steps: Step[] = [];

  if (path.length >= 2) {
    const depart: Step = { kind: 'depart', at: path[0], along: 0, angleDeg: 0, text: '' };
    depart.text = stepText(depart, destination);
    steps.push(depart);
  }
  for (let i = 1; i < path.length - 1; i++) {
    const deg = wrapAngle(heading(path[i], path[i + 1]) - heading(path[i - 1], path[i])) * 180 / Math.PI;
    if (Math.abs(deg) < minTurn) continue;
    const kind = classifyTurn(deg);
    if (kind === 'straight') continue;
    const step: Step = {
      kind, at: path[i], along: cumulative[i], angleDeg: Math.round(deg),
      landmark: opts.landmark?.(path[i]) ?? undefined, text: '',
    };
    step.text = stepText(step, destination);
    steps.push(step);
  }
  if (path.length >= 1) {
    const end = path[path.length - 1];
    const arrive: Step = { kind: 'arrive', at: end, along: length, angleDeg: 0, text: '' };
    arrive.text = stepText(arrive, destination);
    steps.push(arrive);
  }
  return { path, cumulative, length, steps, destination };
}

/* ---------------------------------------------------------------- tracker */

export interface Projection {
  /** Closest point on the route. */
  point: Pt;
  /** Arc length of that point from the route start. */
  along: number;
  /** Lateral distance from the route, metres. */
  offset: number;
  segment: number;
}

export function projectOntoRoute(route: Route, p: Pt): Projection {
  const { path, cumulative } = route;
  if (path.length === 1) {
    return { point: path[0], along: 0, offset: Math.hypot(p[0] - path[0][0], p[1] - path[0][1]), segment: 0 };
  }
  let best: Projection = { point: path[0], along: 0, offset: Infinity, segment: 0 };
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i], b = path[i + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
    const q: Pt = [a[0] + t * dx, a[1] + t * dy];
    const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (d < best.offset) best = { point: q, along: cumulative[i] + t * Math.sqrt(len2), offset: d, segment: i };
  }
  return best;
}

/** Point `distance` metres along the route (clamped to the ends). */
export function pointAlong(route: Route, distance: number): Pt {
  const { path, cumulative } = route;
  if (distance <= 0 || path.length === 1) return path[0];
  for (let i = 1; i < path.length; i++) {
    if (cumulative[i] >= distance) {
      const seg = cumulative[i] - cumulative[i - 1] || 1;
      const t = (distance - cumulative[i - 1]) / seg;
      return [path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t, path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t];
    }
  }
  return path[path.length - 1];
}

export type TrackState = 'on-route' | 'off-route' | 'arrived';

export interface TrackUpdate {
  state: TrackState;
  remaining: number;
  progress: number;
  next: Step;
  toNext: number;
  instruction: string;
  /** Point a little way ahead on the route, for an arrow to aim at. */
  lookahead: Pt;
}

export interface TrackerOptions {
  /** Lateral distance at which we consider the walker lost, metres. */
  offRouteM?: number;
  /** Radius around the goal that counts as arrival, metres. */
  arriveM?: number;
  /** How far ahead the arrow target sits, metres. */
  lookaheadM?: number;
}

export class RouteTracker {
  private furthest = 0;
  readonly offRouteM: number;
  readonly arriveM: number;
  readonly lookaheadM: number;

  constructor(readonly route: Route, opts: TrackerOptions = {}) {
    this.offRouteM = opts.offRouteM ?? 1.2;
    this.arriveM = opts.arriveM ?? 0.7;
    this.lookaheadM = opts.lookaheadM ?? 1.5;
  }

  update(p: Pt): TrackUpdate {
    const { route } = this;
    const proj = projectOntoRoute(route, p);
    // Progress only moves forward so a walker idling at a corner doesn't flip
    // between "before" and "after" the turn.
    this.furthest = Math.max(this.furthest, proj.along);
    const along = Math.max(proj.along, this.furthest - 0.5);
    const goal = route.path[route.path.length - 1];
    const toGoal = Math.hypot(p[0] - goal[0], p[1] - goal[1]);
    const remaining = Math.max(0, route.length - along);
    const next = route.steps.find((s) => s.kind !== 'depart' && s.along > along + 0.15)
      ?? route.steps[route.steps.length - 1];
    const toNext = Math.max(0, next.along - along);
    let state: TrackState = 'on-route';
    if (toGoal <= this.arriveM) state = 'arrived';
    else if (proj.offset > this.offRouteM) state = 'off-route';
    const instruction = state === 'arrived'
      ? `ARRIVED · ${route.destination.toUpperCase()}`
      : state === 'off-route'
        ? 'OFF ROUTE · REROUTING'
        : liveInstruction(next, toNext, route.destination);
    return {
      state,
      remaining: state === 'arrived' ? 0 : remaining,
      progress: route.length ? Math.min(1, along / route.length) : 1,
      next,
      toNext,
      instruction,
      lookahead: pointAlong(route, along + this.lookaheadM),
    };
  }
}

/* ----------------------------------------------------------- auto-walk */

export interface PursuitOptions {
  speed?: number;        // m/s on a straight
  turnRate?: number;     // rad/s
  slowAngle?: number;    // heading error (rad) at which forward speed reaches 0
}

/**
 * One pure-pursuit step: turn toward `target` at a bounded rate and move
 * forward, slowing down while the heading error is large so the walker
 * pivots on tight corners instead of cutting them. Collision is the caller's
 * job (it knows the costmap); this returns the intended move.
 */
export function pursuitStep(
  pos: Pt, heading: number, target: Pt, dt: number, opts: PursuitOptions = {},
): { heading: number; dx: number; dy: number } {
  const speed = opts.speed ?? WALK_SPEED_MPS;
  const turnRate = opts.turnRate ?? 2.6;
  const slowAngle = opts.slowAngle ?? 1.2;
  const want = Math.atan2(target[1] - pos[1], target[0] - pos[0]);
  const err = wrapAngle(want - heading);
  const maxTurn = turnRate * dt;
  const turn = Math.max(-maxTurn, Math.min(maxTurn, err));
  const h = heading + turn;
  const remaining = Math.hypot(target[0] - pos[0], target[1] - pos[1]);
  const along = Math.max(0, 1 - Math.abs(wrapAngle(want - h)) / slowAngle);
  const step = Math.min(remaining, speed * along * dt);
  return { heading: h, dx: Math.cos(h) * step, dy: Math.sin(h) * step };
}
