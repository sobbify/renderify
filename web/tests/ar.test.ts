import { describe, expect, it } from 'vitest';
import { StepDetector, headingFromReadings, matchPayload, parseAnchors } from '../src/ar';

const anchors = parseAnchors({
  anchors: [
    { id: 'a1', label: 'Hall', position: [1, 2], heading: 0, payload: 'custom-text-1' },
    { id: 'a2', position: [3, 4], heading: 1.57 },
    { id: 'a2', position: [9, 9], heading: 0 },          // duplicate id, dropped
    { id: 'bad', position: [1], heading: 0 },             // bad position, dropped
    { id: 'nohead', position: [1, 1] },                   // missing heading, dropped
  ],
});

describe('anchors', () => {
  it('parses and filters', () => {
    expect(anchors.map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(anchors[1].label).toBe('A2');
    expect(parseAnchors(null)).toEqual([]);
  });

  it('matches every payload style', () => {
    expect(matchPayload('custom-text-1', anchors, 'home')?.id).toBe('a1');
    expect(matchPayload('https://x.io/viewer/?capture=home&anchor=a2', anchors, 'home')?.id).toBe('a2');
    expect(matchPayload('ag:home:a2', anchors, 'home')?.id).toBe('a2');
    expect(matchPayload('a1', anchors, 'home')?.id).toBe('a1');
  });

  it('refuses signs from another capture or unknown ids', () => {
    expect(matchPayload('https://x.io/?capture=office&anchor=a2', anchors, 'home')).toBeNull();
    expect(matchPayload('ag:office:a2', anchors, 'home')).toBeNull();
    expect(matchPayload('https://example.com/menu', anchors, 'home')).toBeNull();
    expect(matchPayload('zz', anchors, 'home')).toBeNull();
  });
});

describe('heading from device readings', () => {
  it('turning left raises alpha and the nav heading', () => {
    expect(headingFromReadings(0, 100, 190, false)).toBeCloseTo(Math.PI / 2);
  });

  it('compass readings are clockwise', () => {
    expect(headingFromReadings(0, 10, 100, true)).toBeCloseTo(-Math.PI / 2);
  });

  it('wraps around north', () => {
    expect(headingFromReadings(Math.PI, 350, 10, false)).toBeCloseTo(-Math.PI + (20 * Math.PI) / 180);
  });
});

describe('step detector', () => {
  it('counts steps in a walking-like signal and ignores standing still', () => {
    const d = new StepDetector();
    const hz = 60;
    // 3 s standing (gravity + noise), then 5 s walking at 1.8 steps/s
    let t = 0;
    for (let i = 0; i < 3 * hz; i++, t += 1 / hz) d.push(t, 9.81 + Math.sin(i * 1.7) * 0.05);
    expect(d.count).toBe(0);
    for (let i = 0; i < 5 * hz; i++, t += 1 / hz) {
      d.push(t, 9.81 + 3 * Math.max(0, Math.sin(2 * Math.PI * 1.8 * (t - 3))));
    }
    expect(d.count).toBeGreaterThanOrEqual(8);
    expect(d.count).toBeLessThanOrEqual(10);
  });

  it('enforces a minimum gap between steps', () => {
    const d = new StepDetector(1, 0.5);
    d.push(0, 9.8);
    let n = 0;
    for (let i = 1; i < 60; i++) if (d.push(i / 60, i % 4 < 2 ? 14 : 9.8)) n++;
    expect(n).toBeLessThanOrEqual(2);
  });
});
