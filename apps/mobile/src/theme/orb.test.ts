import { describe, expect, it } from 'vitest';

import { ORB_START_S, orbPaths } from './orb';

const dots = (path: string) =>
  [...path.matchAll(/M(\S+) (\S+)a(\S+) /g)].map(([, left, y, r]) => ({
    x: Number(left) + Number(r),
    y: Number(y),
    r: Number(r),
  }));

describe('orbPaths', () => {
  it('draws 30 track dots and 9 travellers, all inside the picture, at any moment', () => {
    for (const size of [20, 26, 30])
      for (let second = 0; second < 120; second += 0.7) {
        const { track, travellers } = orbPaths(size, second);
        expect(track + travellers).not.toMatch(/NaN|Infinity|--/);
        expect(dots(track)).toHaveLength(30);
        expect(dots(travellers)).toHaveLength(9);
        for (const { x, y, r } of dots(track + travellers)) {
          expect(Math.min(x, y) - r).toBeGreaterThanOrEqual(0);
          expect(Math.max(x, y) + r).toBeLessThanOrEqual(size);
        }
      }
  });

  it('moves with time, and the same moment is always the same picture', () => {
    expect(orbPaths(26, 1)).toEqual(orbPaths(26, 1));
    expect(orbPaths(26, 1.05).travellers).not.toBe(orbPaths(26, 1).travellers);
  });

  it('the still picture is a globe, not a line: its dots spread both ways', () => {
    const at = dots(orbPaths(26, ORB_START_S).travellers);
    for (const axis of ['x', 'y'] as const) {
      const values = at.map((dot) => dot[axis]);
      expect(Math.max(...values) - Math.min(...values)).toBeGreaterThan(26 * 0.35);
    }
  });
});
