import { describe, expect, it } from 'vitest';
import {
  RouteTracker, buildRoute, classifyTurn, formatDistance, formatEta, liveInstruction, pursuitStep,
  pathLength, pointAlong, projectOntoRoute, segmentClear, simplifyRdp, stringPull, wrapAngle,
  type Pt,
} from '../src/guidance';

/** Dense L-shaped grid path: east 5 m, then north 4 m (a LEFT turn, z up). */
function lPath(step = 0.25): Pt[] {
  const out: Pt[] = [];
  for (let x = 0; x <= 5 + 1e-9; x += step) out.push([x, 0]);
  for (let y = step; y <= 4 + 1e-9; y += step) out.push([5, y]);
  return out;
}

describe('geometry', () => {
  it('measures path length', () => {
    expect(pathLength(lPath())).toBeCloseTo(9);
    expect(pathLength([[0, 0]])).toBe(0);
  });

  it('simplifies collinear points away but keeps corners', () => {
    expect(simplifyRdp(lPath(), 0.05)).toEqual([[0, 0], [5, 0], [5, 4]]);
  });

  it('keeps tiny paths untouched', () => {
    expect(simplifyRdp([[0, 0], [1, 1]], 0.1)).toEqual([[0, 0], [1, 1]]);
  });

  it('string-pulls a staircase into a diagonal when the way is clear', () => {
    const stairs: Pt[] = [[0, 0], [1, 0], [1, 1], [2, 1], [2, 2]];
    expect(stringPull(stairs, () => true)).toEqual([[0, 0], [2, 2]]);
    expect(stringPull(stairs, () => false)).toEqual(stairs);
  });

  it('samples segments for collisions', () => {
    const wallAtX2 = (x: number) => Math.abs(x - 2) < 0.05;
    expect(segmentClear([0, 0], [4, 0], wallAtX2, 0.05)).toBe(false);
    expect(segmentClear([0, 0], [1.5, 0], wallAtX2, 0.05)).toBe(true);
  });

  it('wraps angles into (-π, π]', () => {
    expect(wrapAngle(3 * Math.PI)).toBeCloseTo(Math.PI);
    expect(wrapAngle(-3 * Math.PI / 2)).toBeCloseTo(Math.PI / 2);
    expect(wrapAngle(0.3)).toBeCloseTo(0.3);
  });

  it('classifies turns (positive = left)', () => {
    expect(classifyTurn(10)).toBe('straight');
    expect(classifyTurn(40)).toBe('slight-left');
    expect(classifyTurn(90)).toBe('left');
    expect(classifyTurn(-90)).toBe('right');
    expect(classifyTurn(-135)).toBe('sharp-right');
    expect(classifyTurn(175)).toBe('u-turn');
  });
});

describe('words', () => {
  it('formats distances at sensible precision', () => {
    expect(formatDistance(0.43)).toBe('0.4 M');
    expect(formatDistance(3.3)).toBe('3.5 M');
    expect(formatDistance(12.6)).toBe('13 M');
    expect(formatDistance(NaN)).toBe('—');
  });

  it('formats ETAs', () => {
    expect(formatEta(6, 1.2)).toBe('5 S');
    expect(formatEta(72, 1.2)).toBe('1 MIN');
    expect(formatEta(90, 1.2)).toBe('1 MIN 15 S');
    expect(formatEta(0)).toBe('1 S');
  });
});

describe('buildRoute', () => {
  it('produces depart, one left turn and arrive for an L', () => {
    const r = buildRoute(lPath(), { destination: 'Desk', landmark: (at) => (at[0] === 5 ? 'Fridge' : null) });
    expect(r.length).toBeCloseTo(9);
    expect(r.steps.map((s) => s.kind)).toEqual(['depart', 'left', 'arrive']);
    const turn = r.steps[1];
    expect(turn.along).toBeCloseTo(5);
    expect(turn.angleDeg).toBe(90);
    expect(turn.landmark).toBe('Fridge');
    expect(turn.text).toBe('TURN LEFT · BY FRIDGE');
    expect(r.steps[2].text).toBe('ARRIVE · DESK');
  });

  it('detects a right turn', () => {
    const r = buildRoute([[0, 0], [3, 0], [3, -3]]);
    expect(r.steps[1].kind).toBe('right');
  });

  it('drops gentle bends', () => {
    const r = buildRoute([[0, 0], [3, 0], [6, 0.6]], { minTurnDeg: 25 });
    expect(r.steps.map((s) => s.kind)).toEqual(['depart', 'arrive']);
  });

  it('copes with a single point', () => {
    const r = buildRoute([[1, 1]]);
    expect(r.length).toBe(0);
    expect(r.steps.map((s) => s.kind)).toEqual(['arrive']);
  });
});

describe('tracking', () => {
  const route = buildRoute(lPath(), { destination: 'Desk' });

  it('projects onto the route', () => {
    const p = projectOntoRoute(route, [2, 0.5]);
    expect(p.along).toBeCloseTo(2);
    expect(p.offset).toBeCloseTo(0.5);
    expect(pointAlong(route, 6)).toEqual([5, 1]);
    expect(pointAlong(route, 999)).toEqual([5, 4]);
    expect(pointAlong(route, -1)).toEqual([0, 0]);
  });

  it('announces the upcoming turn with distance', () => {
    const t = new RouteTracker(route);
    const u = t.update([1.5, 0]);
    expect(u.state).toBe('on-route');
    expect(u.next.kind).toBe('left');
    expect(u.toNext).toBeCloseTo(3.5);
    expect(u.instruction).toBe('TURN LEFT IN 3.5 M');
    expect(u.remaining).toBeCloseTo(7.5);
    expect(u.lookahead[0]).toBeCloseTo(3);
  });

  it('moves on to the arrival after the corner', () => {
    const t = new RouteTracker(route);
    t.update([4, 0]);
    const u = t.update([5, 1.5]);
    expect(u.next.kind).toBe('arrive');
    expect(u.instruction).toBe('DESK IN 2.5 M');
  });

  it('flags off-route walkers', () => {
    const t = new RouteTracker(route, { offRouteM: 1 });
    expect(t.update([2, 2.5]).state).toBe('off-route');
  });

  it('detects arrival', () => {
    const t = new RouteTracker(route, { arriveM: 0.5 });
    const u = t.update([5, 3.7]);
    expect(u.state).toBe('arrived');
    expect(u.remaining).toBe(0);
    expect(u.progress).toBeGreaterThan(0.9);
  });

  it('does not slide backwards when the walker loiters', () => {
    const t = new RouteTracker(route);
    t.update([4.9, 0]);
    const back = t.update([3, 0]);
    // progress is clamped to within half a metre of the furthest point reached
    expect(back.remaining).toBeLessThanOrEqual(route.length - 4.4 + 1e-6);
  });

  it('phrases live instructions', () => {
    const dep = route.steps[0];
    expect(liveInstruction(dep, 0, 'Desk')).toBe('HEAD OUT');
    expect(liveInstruction(route.steps[2], 0.2, 'Desk')).toBe('ARRIVED · DESK');
  });
});

describe('auto-walk (pure pursuit)', () => {
  it('turns at a bounded rate before moving off', () => {
    // facing +x, target straight behind: turn first, barely move
    const s = pursuitStep([0, 0], 0, [-5, 0], 0.1, { turnRate: 2, speed: 1.2 });
    expect(Math.abs(s.heading)).toBeCloseTo(0.2);
    expect(Math.hypot(s.dx, s.dy)).toBe(0);
  });

  it('walks at full speed when aligned and never overshoots', () => {
    const s = pursuitStep([0, 0], 0, [5, 0], 0.5, { speed: 1.2 });
    expect(s.dx).toBeCloseTo(0.6);
    const near = pursuitStep([0, 0], 0, [0.1, 0], 0.5, { speed: 1.2 });
    expect(near.dx).toBeCloseTo(0.1);
  });

  it('follows an L route to the end', () => {
    const route = buildRoute(lPath(), { destination: 'Desk' });
    let p: Pt = [0, 0], h = 0;
    for (let i = 0; i < 2000; i++) {
      const proj = projectOntoRoute(route, p);
      const s = pursuitStep(p, h, pointAlong(route, proj.along + 0.8), 1 / 60);
      h = s.heading; p = [p[0] + s.dx, p[1] + s.dy];
      expect(projectOntoRoute(route, p).offset).toBeLessThan(0.5);   // stays near the line
    }
    expect(Math.hypot(p[0] - 5, p[1] - 4)).toBeLessThan(0.05);
  });
});
