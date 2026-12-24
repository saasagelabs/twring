import { describe, expect, it } from 'vitest';

import {
  LAUNCH_DONE_MS,
  LAUNCH_DRAW_MS,
  LAUNCH_FINISHED,
  LAUNCH_FIRST_LIGHT,
  LAUNCH_MAX_STEP_MS,
  LAUNCH_PATH_LENGTH,
  launchClock,
  launchCoverLifts,
  launchFrame,
  launchMode,
  launchShowsStillConnecting,
} from './launch';

const normal = {
  firstThisRun: true,
  active: true,
  deepLink: false,
  ringQueued: false,
  shortcut: false,
  reducedMotion: false,
};

describe('launchFrame', () => {
  it('starts on the first point of light the native splash shows', () => {
    const start = launchFrame(0);
    expect(start.drawn).toBeCloseTo(LAUNCH_FIRST_LIGHT / LAUNCH_PATH_LENGTH);
    expect(start.tip).toBe(0);
    expect(start.glow).toBe(0);
    expect(start.settle).toBe(0);
    expect(start.wordmark).toBe(0);
    expect(start.ringOpacity).toBe(0);
  });

  it('draws the mark in about 0.7 s, slow to start and quick to finish', () => {
    expect(launchFrame(200).drawn).toBeLessThan(0.3);
    expect(launchFrame(400).drawn).toBeGreaterThan(0.5);
    expect(launchFrame(LAUNCH_DRAW_MS).drawn).toBe(1);
    expect(launchFrame(LAUNCH_DRAW_MS).settle).toBe(0);
  });

  it('only grows as time passes', () => {
    let last = launchFrame(0);
    for (let ms = 50; ms <= 1200; ms += 50) {
      const now = launchFrame(ms);
      expect(now.drawn).toBeGreaterThanOrEqual(last.drawn);
      expect(now.settle).toBeGreaterThanOrEqual(last.settle);
      expect(now.ringRadius).toBeGreaterThanOrEqual(last.ringRadius);
      last = now;
    }
  });

  it('opens one ring that fades out before the logo is done', () => {
    expect(launchFrame(600).ringOpacity).toBeGreaterThan(0);
    expect(launchFrame(1000).ringOpacity).toBe(0);
  });

  it('ends on the finished logo at about 1.1 s', () => {
    const end = launchFrame(LAUNCH_DONE_MS);
    expect(end).toMatchObject({ drawn: 1, tip: 0, settle: 1, wordmark: 1, ringOpacity: 0 });
    expect(end.glow).toBeCloseTo(LAUNCH_FINISHED.glow);
    expect(launchFrame(5000)).toEqual(end);
  });
});

describe('launchMode', () => {
  it('plays on a normal cold open', () => {
    expect(launchMode(normal)).toBe('play');
  });

  it('shows the finished logo still with reduced motion', () => {
    expect(launchMode({ ...normal, reducedMotion: true })).toBe('still');
  });

  it.each([
    ['a ring or notification', { ringQueued: true }],
    ['a link', { deepLink: true }],
    ['a shortcut', { shortcut: true }],
    ['a start in the background', { active: false }],
    ['a return to the app', { firstThisRun: false }],
  ])('never plays for %s', (_name, change) => {
    expect(launchMode({ ...normal, ...change })).toBe('skip');
    expect(launchMode({ ...normal, ...change, reducedMotion: true })).toBe('skip');
  });
});

describe('launchCoverLifts', () => {
  it('waits for both the logo and the app', () => {
    expect(launchCoverLifts({ logoDone: false, appReady: true, ringQueued: false })).toBe(false);
    expect(launchCoverLifts({ logoDone: true, appReady: false, ringQueued: false })).toBe(false);
    expect(launchCoverLifts({ logoDone: true, appReady: true, ringQueued: false })).toBe(true);
  });

  it('lifts at once for a ring screen', () => {
    expect(launchCoverLifts({ logoDone: false, appReady: false, ringQueued: true })).toBe(true);
  });
});

it('says it is still connecting only under the finished logo of a slow open', () => {
  expect(launchShowsStillConnecting({ logoDone: false, slow: true })).toBe(false);
  expect(launchShowsStillConnecting({ logoDone: true, slow: false })).toBe(false);
  expect(launchShowsStillConnecting({ logoDone: true, slow: true })).toBe(true);
});

describe('launchClock', () => {
  it('waits for dropped frames, so the drawing is never skipped', () => {
    // The app mounting under the cover blocked the screen for 400 ms on a real phone.
    expect(launchClock(0, 400)).toBe(LAUNCH_MAX_STEP_MS);
    expect(launchFrame(launchClock(0, 400)).drawn).toBeLessThan(0.05);
  });

  it('follows normal frames and stops at the end', () => {
    expect(launchClock(100, 16)).toBe(116);
    expect(launchClock(LAUNCH_DONE_MS - 5, 16)).toBe(LAUNCH_DONE_MS);
    expect(launchClock(100, -3)).toBe(100);
  });
});
