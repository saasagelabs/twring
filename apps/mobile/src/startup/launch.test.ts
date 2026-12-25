import { describe, expect, it } from 'vitest';

import {
  LAUNCH_BLINK_END_MS,
  LAUNCH_BLINK_SHUT_MS,
  LAUNCH_BLINK_START_MS,
  LAUNCH_DONE_MS,
  LAUNCH_FADE_MS,
  LAUNCH_MAX_STEP_MS,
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
  const start = { eyes: 1, sweep: 0, grow: 0 };

  it('starts on the picture the native splash shows, and holds it while that leaves', () => {
    expect(launchFrame(0)).toEqual(start);
    for (const leaves of Object.values(LAUNCH_SPLASH_LEAVES_MS)) {
      expect(launchFrame(-leaves)).toEqual(start);
      expect(launchClock(-leaves, 400)).toBeLessThan(0);
    }
  });

  it('keeps the splash size until the eyes have shut, in case the splash leaves late', () => {
    expect(launchFrame(LAUNCH_BLINK_SHUT_MS).grow).toBe(0);
    expect(launchFrame(LAUNCH_BLINK_SHUT_MS + 20).grow).toBeGreaterThan(0);
  });

  it('blinks once: shut to a thin line, open again before the end', () => {
    expect(launchFrame(LAUNCH_BLINK_SHUT_MS).eyes).toBeCloseTo(0.06);
    expect(launchFrame(LAUNCH_BLINK_END_MS).eyes).toBe(1);
    let turns = 0;
    let falling = true;
    for (let ms = LAUNCH_BLINK_START_MS + 1; ms <= LAUNCH_BLINK_END_MS; ms += 1) {
      const down = launchFrame(ms).eyes < launchFrame(ms - 1).eyes;
      if (down !== falling) turns += 1;
      falling = down;
    }
    expect(turns).toBe(1);
  });

  it('sweeps the light one way and only grows', () => {
    let last = launchFrame(0);
    for (let ms = 5; ms <= 120; ms += 5) {
      const now = launchFrame(ms);
      expect(now.sweep).toBeGreaterThanOrEqual(last.sweep);
      expect(now.grow).toBeGreaterThanOrEqual(last.grow);
      last = now;
    }
  });

  it('ends at full size with open eyes and the light gone by', () => {
    expect(launchFrame(LAUNCH_DONE_MS)).toEqual({ eyes: 1, sweep: 1, grow: 1 });
    expect(launchFrame(5000)).toEqual(launchFrame(LAUNCH_DONE_MS));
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
  it('waits for dropped frames, so the blink is never skipped', () => {
    // The app mounting under the cover blocked the screen for 400 ms on a real phone.
    expect(launchClock(0, 400)).toBe(LAUNCH_MAX_STEP_MS);
  });

  it.each([
    ['60 Hz', 1000 / 60, 7],
    ['120 Hz', 1000 / 120, 14],
    ['late frames', 200, 7],
  ])('plays the whole launch in a blink at %s', (_name, frame, frames) => {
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
