import { describe, expect, it } from 'vitest';

import { DuckDetector, applyGain } from './duck';

/** Plays `frames` agent frames, with the caller heard at `peak` on each one. */
function play(detector: DuckDetector, start: number, frames: number, peak: number) {
  const onsets = [];
  let t = start;
  for (let i = 0; i < frames; i += 1) {
    detector.agentFrame(t);
    const onset = detector.callerFrame(t, peak);
    if (onset) onsets.push({ at: t, ...onset });
    t += 20;
  }
  return { onsets, t };
}

describe('DuckDetector', () => {
  it('is not armed until a second of agent audio has gone out', () => {
    const detector = new DuckDetector();
    const { onsets } = play(detector, 0, 49, -5);
    expect(onsets).toEqual([]);
  });

  it('learns loud speakerphone echo during warm-up and fires only 10 dB over it, after 60 ms', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -20);
    // Echo at its usual level, and a little over it, never fires.
    const echo = play(detector, t, 40, -14);
    expect(echo.onsets).toEqual([]);
    t = echo.t;
    // Floor is now -14; the caller must pass -4.
    const voice = play(detector, t, 3, -2);
    expect(voice.onsets).toEqual([{ at: t + 40, peakDbfs: -2, floorDbfs: -14 }]);
  });

  it('in a quiet room never fires below the old -35 dBFS level', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -70);
    const soft = play(detector, t, 10, -40);
    expect(soft.onsets).toEqual([]);
    t = soft.t;
    // The -40 frames were learned as echo: the bar is now -30 (not above it), so -25 fires.
    const voice = play(detector, t, 3, -25);
    expect(voice.onsets).toHaveLength(1);
    expect(voice.onsets[0]?.floorDbfs).toBe(-40);
  });

  it('fires once per burst of voice: the caller must go quiet 300 ms before the next', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -60);
    const first = play(detector, t, 50, -10);
    expect(first.onsets).toHaveLength(1);
    t = first.t;
    const pause = play(detector, t, 14, -60);
    t = pause.t;
    expect(play(detector, t, 3, -10).onsets).toEqual([]); // 280 ms of quiet is not enough
    const rested = new DuckDetector();
    ({ t } = play(rested, 0, 60, -60));
    expect(play(rested, t, 3, -10).onsets).toHaveLength(1);
    ({ t } = play(rested, t + 60, 15, -60));
    expect(play(rested, t, 3, -10).onsets).toHaveLength(1);
  });

  it('a short loud blip (under 60 ms) does not fire', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -60);
    ({ t } = play(detector, t, 2, -10));
    expect(play(detector, t, 1, -60).onsets).toEqual([]);
  });

  it('frozen (while ducked): never fires and the floor learns nothing', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -60);
    detector.setFrozen(true);
    const ducked = play(detector, t, 50, -5);
    expect(ducked.onsets).toEqual([]);
    detector.setFrozen(false);
    t = ducked.t;
    // Had the caller's -5 been learned as echo, -20 would not fire.
    const after = play(detector, t + 400, 3, -20);
    expect(after.onsets).toHaveLength(1);
  });

  it('caller frames with no agent audio going out are neither onsets nor echo evidence', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -60);
    t += 2_000; // the agent stopped talking
    for (let i = 0; i < 20; i += 1) {
      expect(detector.callerFrame(t, -5)).toBeUndefined();
      t += 20;
    }
    // The -5 frames did not raise the floor: in a new answer, once re-armed, -20 fires.
    ({ t } = play(detector, t, 55, -60));
    expect(play(detector, t, 3, -20).onsets).toHaveLength(1);
  });

  it('learns a jump in echo from an onset that came to nothing, and does not fire on it again', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -45); // soft echo: the bar is -35
    const louder = play(detector, t, 3, -30); // the agent got louder: echo now over the bar
    expect(louder.onsets).toHaveLength(1);
    detector.learnEcho(-30);
    ({ t } = play(detector, louder.t, 15, -60)); // quiet reset
    expect(play(detector, t, 10, -30).onsets).toEqual([]);
    expect(play(detector, t + 200, 3, -15).onsets).toHaveLength(1);
  });

  it('snapshot: armed, floor, the loudest recent caller frame and the longest loud run', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -50);
    ({ t } = play(detector, t, 2, -30));
    ({ t } = play(detector, t, 1, -50));
    expect(detector.snapshot(t)).toEqual({
      armed: true,
      frozen: false,
      floorDbfs: -50,
      callerPeakDbfs: -30,
      longestLoudFrames: 2,
    });
    expect(new DuckDetector().snapshot(0).armed).toBe(false);
  });
});

describe('applyGain', () => {
  it('returns the same frame at unity gain', () => {
    const frame = new Int16Array([1, 2, 3]);
    expect(applyGain(frame, 1, 1)).toBe(frame);
  });

  it('ramps linearly to the target across the frame and clamps', () => {
    const out = applyGain(new Int16Array([1000, 1000, 1000, 1000]), 1, 0);
    expect(Array.from(out)).toEqual([750, 500, 250, 0]);
    const flat = applyGain(new Int16Array([30000, -30000]), 2, 2);
    expect(Array.from(flat)).toEqual([32767, -32768]);
  });
});
