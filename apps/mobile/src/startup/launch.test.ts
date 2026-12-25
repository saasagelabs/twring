import { describe, expect, it } from 'vitest';

import {
  LAUNCH_DONE_MS,
  LAUNCH_DRAW_MS,
  LAUNCH_FADE_MS,
  LAUNCH_FINISHED,
  LAUNCH_FIRST_LIGHT,
  LAUNCH_MAX_STEP_MS,
  LAUNCH_PATH_LENGTH,
  LAUNCH_SPLASH_LEAVES_MS,
  launchAppReady,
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

  it('draws the mark in about 70 ms, slow to start and quick to finish', () => {
    expect(launchFrame(20).drawn).toBeLessThan(0.3);
    expect(launchFrame(40).drawn).toBeGreaterThan(0.5);
    expect(launchFrame(LAUNCH_DRAW_MS).drawn).toBe(1);
    expect(launchFrame(LAUNCH_DRAW_MS).settle).toBe(0);
  });

  it('only grows as time passes', () => {
    let last = launchFrame(0);
    for (let ms = 5; ms <= 120; ms += 5) {
      const now = launchFrame(ms);
      expect(now.drawn).toBeGreaterThanOrEqual(last.drawn);
      expect(now.settle).toBeGreaterThanOrEqual(last.settle);
      expect(now.ringRadius).toBeGreaterThanOrEqual(last.ringRadius);
      last = now;
    }
  });

  it('leads the stroke with the white tip', () => {
    expect(launchFrame(35).tip).toBeGreaterThan(0.9);
  });

  it('opens one ring that fades out before the logo is done', () => {
    expect(launchFrame(60).ringOpacity).toBeGreaterThan(0);
    expect(launchFrame(100).ringOpacity).toBe(0);
  });

  it('ends on the finished logo at about 110 ms', () => {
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

describe('launchAppReady', () => {
  const agents = {
    mounted: true,
    firstRunOpening: false,
    agentsFirst: true,
    screen: 'laid-out' as const,
    capped: false,
  };

  it('waits for the rows on Agents, never lifting on the skeleton', () => {
    expect(launchAppReady(agents)).toBe(false);
    expect(launchAppReady({ ...agents, screen: 'drawn' })).toBe(true);
  });

  it('never holds the app past the cap', () => {
    expect(launchAppReady({ ...agents, capped: true })).toBe(true);
    expect(launchAppReady({ ...agents, screen: 'mounting', capped: true })).toBe(true);
  });

  it('shows sign-in, consent and full once laid out', () => {
    expect(launchAppReady({ ...agents, agentsFirst: false })).toBe(true);
    expect(launchAppReady({ ...agents, agentsFirst: false, screen: 'mounting' })).toBe(false);
  });

  it('stays while the app waits or first run opens, whatever the cap says', () => {
    expect(launchAppReady({ ...agents, mounted: false, capped: true })).toBe(false);
    expect(launchAppReady({ ...agents, firstRunOpening: true, capped: true })).toBe(false);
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
    expect(launchFrame(launchClock(0, 400)).drawn).toBeLessThan(0.2);
  });

  it('holds the first point of light while the native splash leaves', () => {
    expect(launchFrame(-LAUNCH_SPLASH_LEAVES_MS)).toEqual(launchFrame(0));
    expect(launchClock(-LAUNCH_SPLASH_LEAVES_MS, 400)).toBeLessThan(0);
  });

  it.each([
    ['60 Hz', 1000 / 60, 7],
    ['120 Hz', 1000 / 120, 14],
    ['late frames', 200, 7],
  ])('draws the whole logo in a blink at %s', (_name, frame, frames) => {
    let ms = 0;
    let count = 0;
    while (ms < LAUNCH_DONE_MS) {
      ms = launchClock(ms, frame);
      count += 1;
    }
    expect(count).toBe(frames);
    if (frame < 20) expect(count * frame + LAUNCH_FADE_MS).toBeLessThan(160);
  });

  it('follows normal frames and stops at the end', () => {
    expect(launchClock(50, 16)).toBe(66);
    expect(launchClock(LAUNCH_DONE_MS - 5, 16)).toBe(LAUNCH_DONE_MS);
    expect(launchClock(50, -3)).toBe(50);
  });
});
