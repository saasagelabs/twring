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
    // 400 ms of it: armed, the floor climbs 2 dB a frame, from -70 to -40 in 15 frames.
    const soft = play(detector, t, 20, -40);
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

  it('callerActive: true while the caller stays loud after an onset (frozen too), false after 300 ms quiet', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -60);
    expect(detector.callerActive()).toBe(false);
    const voice = play(detector, t, 3, -10);
    expect(voice.onsets).toHaveLength(1);
    expect(detector.callerActive()).toBe(true);
    detector.setFrozen(true);
    t = play(detector, voice.t, 50, -10).t;
    expect(detector.callerActive()).toBe(true);
    t = play(detector, t, 14, -60).t;
    expect(detector.callerActive()).toBe(true); // 280 ms of quiet
    play(detector, t, 1, -60);
    expect(detector.callerActive()).toBe(false);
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

  it('a voice that swells over a few frames still fires: it never walks the floor up (staging 2026-12-05)', () => {
    // Device test: 3 of 5 real barge-ins logged duck_floor_dbfs == duck_caller_peak_dbfs with no
    // loud frame. Each frame of a rising voice stayed under the bar, was learned as echo and raised
    // the bar for the next one, so the floor climbed with the voice from about -55 to -21.5.
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -55);
    const onsets = [];
    for (const peak of [-50, -44, -38, -32, -26, -21.5, -21.5, -21.5, -21.5, -21.5]) {
      detector.agentFrame(t);
      const onset = detector.callerFrame(t, peak);
      if (onset) onsets.push(onset);
      t += 20;
    }
    expect(onsets).toHaveLength(1);
    expect(onsets[0]?.floorDbfs).toBeLessThan(-40);
  });

  it('stays armed across a pause between sentences: a caller who speaks as the agent resumes fires', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -55);
    t += 600; // the agent paused between sentences; the caller waited
    const resumed = play(detector, t, 10, -21.5);
    expect(resumed.onsets).toHaveLength(1);
    expect(resumed.onsets[0]?.floorDbfs).toBe(-55);
  });

  it('after a long silence it warms up again and learns any level as echo', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -55);
    t += 3_000; // a new answer, seconds later: the phone may have moved to speaker
    const speaker = play(detector, t, 40, -20);
    expect(speaker.onsets).toEqual([]);
    expect(detector.snapshot(speaker.t).floorDbfs).toBe(-20);
  });

  it('still learns echo that creeps up a decibel a frame, and does not fire on it', () => {
    const detector = new DuckDetector();
    let { t } = play(detector, 0, 60, -50);
    for (let peak = -49; peak <= -30; peak += 1) {
      detector.agentFrame(t);
      expect(detector.callerFrame(t, peak)).toBeUndefined();
      t += 20;
    }
    ({ t } = play(detector, t, 20, -30));
    expect(detector.snapshot(t).floorDbfs).toBe(-30);
    expect(play(detector, t, 10, -25).onsets).toEqual([]);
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

describe('DuckDetector.keepArmed (loudspeaker hold, 2026-12-30)', () => {
  function afterPause(keep: boolean) {
    const detector = new DuckDetector();
    const { t } = play(detector, 0, 60, -50);
    const resume = t + 3_000;
    if (keep) detector.keepArmed(resume);
    return play(detector, resume, 5, -10).onsets;
  }

  it('a caller who speaks as the agent goes on after 3 s is heard, not learned as echo', () => {
    expect(afterPause(true)).toHaveLength(1);
    expect(afterPause(false)).toEqual([]);
  });

  it('does not arm a detector that never measured the echo', () => {
    const detector = new DuckDetector();
    detector.keepArmed(0);
    expect(play(detector, 0, 20, -5).onsets).toEqual([]);
  });

  it('remembers when the caller was last loud, with or without an onset', () => {
    const detector = new DuckDetector();
    expect(detector.lastLoudAt()).toBeUndefined();
    detector.callerFrame(100, -10);
    detector.callerFrame(120, -60);
    expect(detector.lastLoudAt()).toBe(100);
  });
});

describe('DuckDetector speech guard (loudspeaker hold, 2026-12-30)', () => {
  /** Agent frames with the caller at each [peak, speech] given, one per 20 ms. */
  function feed(detector: DuckDetector, start: number, frames: [number, number][]) {
    const floors: number[] = [];
    let t = start;
    for (const [peak, speech] of frames) {
      detector.agentFrame(t);
      const onset = detector.callerFrame(t, peak, speech);
      if (onset) floors.push(onset.floorDbfs);
      t += 20;
    }
    return { floors, t };
  }
  const times = <T>(n: number, value: T) => Array.from({ length: n }, () => value);
  /** What the phone leaves of a "wait": it swells, is loud for 100 ms and fades (moto g86). */
  const WORD: [number, number][] = [
    [-39, 0.05],
    [-29, 0.2],
    [-24, 0.39],
    [-21, 0.84],
    [-27, 0.87],
    [-25, 0.88],
    [-33, 0.84],
    [-37, 0.83],
    [-41, 0.83],
    ...times<[number, number]>(5, [-45, 0.6]),
    ...times<[number, number]>(20, [-47, 0.05]),
  ];
  const ECHO = times<[number, number]>(100, [-46, 0.03]);

  /** The same word 4 times within 3 s, each a false duck that learns its level if it may. */
  function repeated(guard: boolean) {
    const detector = new DuckDetector();
    detector.setSpeechGuard(guard);
    let { t } = feed(detector, 0, ECHO);
    const bars: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const word = feed(detector, t, WORD);
      t = word.t;
      bars.push(...word.floors);
      if (word.floors.length > 0) detector.learnEcho(-21);
    }
    return bars;
  }

  it('saying it again is as easy as the first time; without the guard the bar climbs', () => {
    expect(repeated(true)).toEqual([-46, -46, -46, -46]);
    const without = repeated(false);
    expect(without.length).toBeLessThan(4);
  });

  it('still learns echo that grows, and a false onset that was no speech', () => {
    const detector = new DuckDetector();
    detector.setSpeechGuard(true);
    let { t } = feed(detector, 0, ECHO);
    ({ t } = feed(detector, t, times<[number, number]>(40, [-37, 0.1])));
    expect(detector.snapshot(t).floorDbfs).toBe(-37);
    const thump = feed(detector, t, times<[number, number]>(4, [-15, 0.1]));
    expect(thump.floors).toEqual([-37]);
    detector.learnEcho(-15);
    expect(detector.snapshot(thump.t).floorDbfs).toBe(-15);
  });

  it('counts the loud speech since a time, not noise or quiet speech', () => {
    const detector = new DuckDetector();
    detector.setSpeechGuard(true);
    feed(detector, 0, [
      [-10, 0.9],
      [-10, 0.2],
      [-80, 0.9],
      [-10, 0.9],
      [-10, 0.9],
    ]);
    expect(detector.speechMsSince(0)).toBe(60);
    expect(detector.speechMsSince(60)).toBe(40);
    feed(detector, 100, [[-10, 0.6]]);
    expect(detector.speechMsSince(0)).toBe(80);
    expect(detector.speechMsSince(0, 0.9)).toBe(60);
  });

  it('setting the guard it already has changes nothing: echo on its way is still learned', () => {
    const detector = new DuckDetector();
    detector.setSpeechGuard(true);
    let { t } = feed(detector, 0, ECHO);
    for (let i = 0; i < 40; i += 1) {
      detector.setSpeechGuard(true);
      ({ t } = feed(detector, t, [[-40, 0.1]]));
    }
    expect(detector.snapshot(t).floorDbfs).toBe(-40);
  });
});
