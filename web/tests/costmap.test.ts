/**
 * Behaviour tests for the existing grid router (src/nav.ts), which the new
 * navigation and sandbox reroute rely on. The router itself is unchanged.
 */
import { describe, expect, it } from 'vitest';
import type { NavData } from '../src/artifacts';
import { buildRoute, pathLength, type Pt } from '../src/guidance';
import { Costmap } from '../src/nav';

/** 10 x 10 m room, 0.25 m cells, with a wall at x = 5 that has a door at y in [7, 8]. */
function room(): Costmap {
  const cell = 0.25, n = 40;
  const data = new Uint8Array(n * n);
  for (let cy = 0; cy < n; cy++) {
    for (let cx = 0; cx < n; cx++) {
      const edge = cx === 0 || cy === 0 || cx === n - 1 || cy === n - 1;
      const wall = cx === 20 && !(cy >= 28 && cy < 32);
      if (edge || wall) data[cy * n + cx] = 1;
    }
  }
  const nav = {
    version: 1, units: 'meters', cell_m: cell, origin: [0, 0],
    grid: { w: n, h: n, encoding: 'png', legend: {}, data_b64: '' },
    outline: [], trajectory: [], scale_m_per_unit: 1, cam_height_units: 1.5, down_axis_source: 'test',
  } as unknown as NavData;
  return new Costmap(nav, { w: n, h: n, data });
}

describe('costmap routing', () => {
  it('routes through the door, not the wall', () => {
    const c = room();
    const path = c.findPath([2, 2], [8, 2]) as Pt[];
    expect(path).not.toBeNull();
    const crossing = path.find((p, i) => i > 0 && path[i - 1][0] < 5 && p[0] >= 5)!;
    expect(crossing[1]).toBeGreaterThan(7);
    expect(crossing[1]).toBeLessThan(8);
    expect(pathLength(path)).toBeGreaterThan(12);
  });

  it('reroutes around dynamic obstacles and gives up when the door is shut', () => {
    const c = room();
    const before = pathLength(c.findPath([2, 7.5], [8, 7.5]) as Pt[]);
    c.setDynamicObstacles([{ x: 5, y: 7.5, hw: 0.2, hh: 0.6, rot: 0 }]);
    expect(c.findPath([2, 7.5], [8, 7.5])).toBeNull();
    c.setDynamicObstacles([{ x: 3.5, y: 7.5, hw: 0.2, hh: 1.0, rot: 0 }]);
    const after = pathLength(c.findPath([2, 7.5], [8, 7.5]) as Pt[]);
    expect(after).toBeGreaterThan(before);
  });

  it('turns a grid path into a short list of directions', () => {
    const c = room();
    const raw = c.findPath([2, 2], [8, 2]) as Pt[];
    const blocked = (x: number, y: number) => c.isBlockedRadius(x, y, 0.16);
    const route = buildRoute(raw, {
      destination: 'East room',
      clear: (a, b) => {
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const n = Math.ceil(len / 0.1);
        for (let k = 0; k <= n; k++) {
          if (blocked(a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n)) return false;
        }
        return true;
      },
    });
    expect(route.steps[0].kind).toBe('depart');
    expect(route.steps[route.steps.length - 1].kind).toBe('arrive');
    expect(route.steps.length).toBeLessThan(8);
    expect(route.length).toBeLessThanOrEqual(pathLength(raw) + 1e-6);
  });
});
