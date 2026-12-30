import { describe, expect, it, vi } from 'vitest';

import {
  backSwipePlan,
  runBack,
  SWIPE,
  swipeCommits,
  swipeDown,
  swipeMove,
  type Track,
} from './back-swipe';

const plan = (over: Partial<Parameters<typeof backSwipePlan>[0]>) =>
  backSwipePlan({
    os: 'ios',
    iosMajor: 26,
    hasAction: true,
    custom: false,
    canGoBack: true,
    ...over,
  });

describe('who handles the swipe', () => {
  it('leaves a plain Back to the iPhone, anywhere on iOS 26 and at the edge before it', () => {
    expect(plan({})).toEqual({ native: true, js: false, skipEdge: 0 });
    expect(plan({ iosMajor: 18 })).toEqual({ native: true, js: true, skipEdge: 30 });
  });

  it('takes over on iPhone when Back is a step, or nothing is behind', () => {
    const ours = { native: false, js: true, skipEdge: 0 };
    expect(plan({ custom: true })).toEqual(ours);
    expect(plan({ custom: true, iosMajor: 18 })).toEqual(ours);
    expect(plan({ canGoBack: false })).toEqual(ours);
  });

  it('is always ours on Android, off the edge the phone owns', () => {
    for (const custom of [true, false])
      for (const canGoBack of [true, false])
        expect(plan({ os: 'android', custom, canGoBack })).toEqual({
          native: false,
          js: true,
          skipEdge: 32,
        });
  });

  it('is nobody when the screen has no back action', () => {
    for (const os of ['ios', 'android'])
      expect(plan({ os, hasAction: false })).toEqual({ native: false, js: false, skipEdge: 0 });
  });
});

describe('the finger', () => {
  /** Follows a path of [x, y, ms after touching]. */
  const follow = (
    path: [number, number, number][],
    o: { rtl?: boolean; blocked?: boolean; touches?: number; skipEdge?: number } = {},
  ): Track['phase'] => {
    const rtl = o.rtl ?? false;
    const [first, ...rest] = path;
    let track = swipeDown(first[0], first[1], first[2], {
      skipEdge: o.skipEdge ?? 32,
      width: 400,
      rtl,
    });
    for (const [x, y, t] of rest)
      track = swipeMove(track, x, y, t, {
        rtl,
        blocked: o.blocked ?? false,
        touches: o.touches ?? 1,
      });
    return track.phase;
  };
  const right: [number, number, number][] = [
    [100, 300, 0],
    [112, 302, 60],
    [125, 304, 120],
  ];

  it('a quick sideways move is a swipe; a small one is not yet', () => {
    expect(follow(right)).toBe('active');
    expect(follow(right.slice(0, 2))).toBe('moving');
    expect(
      follow([
        [100, 300, 0],
        [104, 300, 30],
      ]),
    ).toBe('down');
  });

  it('a press held first is a long press or a text selection', () => {
    expect(
      follow([
        [100, 300, 0],
        [103, 300, 100],
        [130, 300, 300],
      ]),
    ).toBe('failed');
  });

  it('a slow swipe that moved in time still counts', () => {
    expect(
      follow([
        [100, 300, 0],
        [110, 300, 200],
        [121, 300, 600],
      ]),
    ).toBe('active');
  });

  it('scrolling, the wrong way, two fingers and a seek track are not swipes', () => {
    expect(
      follow([
        [100, 300, 0],
        [106, 313, 60],
      ]),
    ).toBe('failed');
    expect(
      follow([
        [100, 300, 0],
        [87, 300, 60],
      ]),
    ).toBe('failed');
    expect(follow(right, { touches: 2 })).toBe('failed');
    expect(follow(right, { blocked: true })).toBe('failed');
  });

  it('once it is not a swipe it never becomes one', () => {
    expect(
      follow([
        [100, 300, 0],
        [100, 320, 60],
        [180, 300, 120],
      ]),
    ).toBe('failed');
  });

  it('the edge strip belongs to the phone', () => {
    expect(follow([[31, 300, 0]])).toBe('failed');
    expect(follow([[32, 300, 0]])).toBe('down');
    expect(follow([[2, 300, 0]], { skipEdge: 0 })).toBe('down');
  });

  it('mirrors for right-to-left', () => {
    const left = right.map(([x, y, t]): [number, number, number] => [400 - x, y, t]);
    expect(follow(left, { rtl: true })).toBe('active');
    expect(follow(right, { rtl: true })).toBe('failed');
    expect(follow([[370, 300, 0]], { rtl: true })).toBe('failed');
    expect(follow([[31, 300, 0]], { rtl: true })).toBe('down');
  });

  it('goes back past the distance, or on a shorter flick', () => {
    expect(swipeCommits({ dx: 72, dy: 0, vx: 0 }, false)).toBe(true);
    expect(swipeCommits({ dx: 71, dy: 0, vx: 0 }, false)).toBe(false);
    expect(swipeCommits({ dx: 36, dy: 0, vx: 601 }, false)).toBe(true);
    expect(swipeCommits({ dx: 36, dy: 0, vx: 600 }, false)).toBe(false);
    expect(swipeCommits({ dx: 35, dy: 0, vx: 2000 }, false)).toBe(false);
    // Flicked back toward the start, or wandered off up the page.
    expect(swipeCommits({ dx: 40, dy: 0, vx: -900 }, false)).toBe(false);
    expect(swipeCommits({ dx: 80, dy: -120, vx: 900 }, false)).toBe(false);
    expect(swipeCommits({ dx: -72, dy: 0, vx: 0 }, true)).toBe(true);
    expect(swipeCommits({ dx: 72, dy: 0, vx: 900 }, true)).toBe(false);
  });
});

it('runs Back once inside the latch, and again after it', () => {
  const back = vi.fn();
  expect(runBack(back, 10_000)).toBe(true);
  expect(runBack(back, 10_000 + SWIPE.latchMs - 1)).toBe(false);
  expect(back).toHaveBeenCalledTimes(1);
  expect(runBack(back, 10_000 + SWIPE.latchMs)).toBe(true);
  expect(back).toHaveBeenCalledTimes(2);
  // The clock went back.
  expect(runBack(back, 5_000)).toBe(true);
});
