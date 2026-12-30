import { describe, expect, it } from 'vitest';

import { ManualScheduler } from '../calls/testing';
import { CallerVoiceDiagnostics, VoiceEpisodeTracker, type SustainedVoice } from './voice-episode';

/** Feeds `frames` 20 ms frames from `start`; returns the episode if one ended, and the next time. */
function feed(
  tracker: VoiceEpisodeTracker,
  start: number,
  frames: number,
  loud: boolean,
  peak = -20,
) {
  let t = start;
  for (let i = 0; i < frames; i += 1) {
    const ended = tracker.frame(t, peak, loud);
    t += 20;
    if (ended !== undefined) return { ended, t };
  }
  return { ended: undefined, t };
}

describe('VoiceEpisodeTracker', () => {
  it('ignores frames with no episode open', () => {
    const tracker = new VoiceEpisodeTracker();
    expect(feed(tracker, 0, 100, true).ended).toBeUndefined();
  });

  it('counts loud time, gaps and the longest gap, and ends after 700 ms of quiet', () => {
    const tracker = new VoiceEpisodeTracker();
    tracker.onset(0, -18, -40);
    let { t } = feed(tracker, 0, 10, true, -16); // 200 ms loud
    ({ t } = feed(tracker, t, 3, false)); // 60 ms: not a gap
    ({ t } = feed(tracker, t, 5, true));
    ({ t } = feed(tracker, t, 15, false)); // 300 ms gap
    ({ t } = feed(tracker, t, 5, true));
    ({ t } = feed(tracker, t, 6, false)); // 120 ms gap
    const lastLoudStart = t;
    ({ t } = feed(tracker, t, 1, true));
    const quiet = feed(tracker, t, 40, false);
    expect(quiet.ended).toEqual({
      peakDbfs: -16,
      floorDbfs: -40,
      loudMs: 420,
      spanMs: lastLoudStart,
      gaps: 2,
      longestGapMs: 300,
      endQuietMs: 700,
      speechMs: 0,
    });
    // 700 ms of quiet frames: the 35th quiet frame closes it.
    expect(quiet.t - t).toBe(700);
  });

  it('a new onset while open extends the episode', () => {
    const tracker = new VoiceEpisodeTracker();
    tracker.onset(0, -18, -40);
    feed(tracker, 0, 5, true);
    tracker.onset(100, -10, -30);
    expect(tracker.close()).toMatchObject({ floorDbfs: -40, loudMs: 100 });
  });

  it('is capped at 8 s even while the caller stays loud', () => {
    const tracker = new VoiceEpisodeTracker();
    tracker.onset(0, -18, -40);
    const { ended, t } = feed(tracker, 0, 1_000, true);
    expect(t).toBe(8_020);
    expect(ended?.loudMs).toBe(8_020);
  });

  it('close ends the open episode once', () => {
    const tracker = new VoiceEpisodeTracker();
    expect(tracker.close()).toBeUndefined();
    tracker.onset(0, -18, -40);
    expect(tracker.close()).toBeDefined();
    expect(tracker.close()).toBeUndefined();
  });
});

describe('CallerVoiceDiagnostics', () => {
  it('a new onset during the STT grace logs the earlier episode first; STT counts for the new one', () => {
    const scheduler = new ManualScheduler();
    const lines: Record<string, unknown>[] = [];
    const diag = new CallerVoiceDiagnostics(scheduler, (event, fields) =>
      lines.push({ event, ...fields }),
    );
    const detail = { generationId: 'gen_1', duck: 'ducked' as const, sttActive: false };
    diag.onset(-18, -40, detail);
    diag.ended({
      peakDbfs: -18,
      floorDbfs: -40,
      loudMs: 200,
      spanMs: 300,
      gaps: 0,
      longestGapMs: 0,
      endQuietMs: 700,
    });
    scheduler.advance(1_000);
    diag.onset(-18, -40, detail);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ heard: false, loud_ms: 200 });
    scheduler.advance(500);
    diag.sttStarted();
    diag.close();
    expect(lines[1]).toMatchObject({ heard: true, stt_start_ms: 500 });
    expect(lines[2]).toMatchObject({
      event: 'caller_voice_summary',
      episodes: 2,
      episodes_heard: 1,
    });
    expect(scheduler.pending).toBe(0);
  });
});

describe('VoiceEpisodeTracker voice pause trigger', () => {
  function run(pattern: [number, boolean][]) {
    const tracker = new VoiceEpisodeTracker();
    tracker.onset(0, -10, -40);
    let t = 0;
    const hits: { voiceMs: number; detectMs: number }[] = [];
    for (const [frames, loud] of pattern) {
      for (let i = 0; i < frames; i += 1) {
        tracker.frame(t, -10, loud);
        const s = tracker.sustained();
        if (s !== undefined) hits.push(s);
        t += 20;
      }
    }
    return { tracker, hits };
  }

  it('reports once at 200 ms of loud frames', () => {
    const { hits } = run([[20, true]]);
    expect(hits).toEqual([{ voiceMs: 200, detectMs: 180 }]);
  });

  it('a 160 ms burst then quiet is no cut, and its loud ms stay readable', () => {
    const { hits, tracker } = run([
      [8, true],
      [60, false],
    ]);
    expect(hits).toEqual([]);
    expect(tracker.voiceMs()).toBe(160);
  });

  it('gaps up to 60 ms keep the candidate; a longer gap ends it', () => {
    expect(
      run([
        [5, true],
        [3, false],
        [5, true],
      ]).hits,
    ).toHaveLength(1);
    expect(
      run([
        [5, true],
        [4, false],
        [10, true],
      ]).hits,
    ).toEqual([]);
  });

  it('a new onset starts a new candidate', () => {
    const tracker = new VoiceEpisodeTracker();
    tracker.onset(0, -10, -40);
    for (let i = 0; i < 5; i += 1) tracker.frame(i * 20, -10, true);
    for (let i = 5; i < 10; i += 1) tracker.frame(i * 20, -10, false);
    tracker.onset(200, -10, -40);
    let hit;
    for (let i = 10; i < 20; i += 1) {
      tracker.frame(i * 20, -10, true);
      hit ??= tracker.sustained();
    }
    expect(hit).toEqual({ voiceMs: 200, detectMs: 180 });
  });
});

describe('VoiceEpisodeTracker speech gate (2026-12-06)', () => {
  /** Frames of [count, loud, speech probability]; returns the sustained reports. */
  function run(pattern: [number, boolean, number | undefined][]) {
    const tracker = new VoiceEpisodeTracker();
    tracker.onset(0, -10, -40);
    let t = 0;
    const hits: { voiceMs: number; detectMs: number; speechProb?: number }[] = [];
    for (const [frames, loud, prob] of pattern) {
      for (let i = 0; i < frames; i += 1) {
        tracker.frame(t, -10, loud, prob);
        const s = tracker.sustained();
        if (s !== undefined) hits.push(s);
        t += 20;
      }
    }
    return { tracker, hits };
  }

  it('a loud cough the VAD calls not speech never pauses, even after 1 s', () => {
    const { hits } = run([[50, true, 0.1]]);
    expect(hits).toEqual([]);
  });

  it('voiceMs counts every loud frame, speech or not: a 300 ms cough is no click', () => {
    const { tracker, hits } = run([
      [10, true, 0.1],
      [5, true, 0.9],
    ]);
    expect(hits).toEqual([]);
    expect(tracker.voiceMs()).toBe(300);
  });

  it('loud speech pauses at 200 ms, with the probability', () => {
    const { hits } = run([[20, true, 0.9]]);
    expect(hits).toEqual([{ voiceMs: 200, detectMs: 180, speechProb: 0.9 }]);
  });

  it('VAD lag at the start is neutral: the candidate lives and reports after 200 ms of speech', () => {
    const { hits } = run([
      [5, true, 0.1],
      [10, true, 0.8],
    ]);
    expect(hits).toEqual([{ voiceMs: 200, detectMs: 280, speechProb: 0.8 }]);
  });

  it('no probability keeps the level-only timing exactly', () => {
    const { hits } = run([[20, true, undefined]]);
    expect(hits).toEqual([{ voiceMs: 200, detectMs: 180 }]);
  });

  it('reports speech_max and speech_ms in the episode stats', () => {
    const { tracker } = run([
      [5, true, 0.2],
      [4, true, 0.777],
      [3, false, 0.6],
    ]);
    expect(tracker.close()).toMatchObject({ loudMs: 180, speechMax: 0.78, speechMs: 80 });
  });

  it('without probabilities speech_max is absent', () => {
    const { tracker } = run([[5, true, undefined]]);
    const stats = tracker.close();
    expect(stats).not.toHaveProperty('speechMax');
    expect(stats?.speechMs).toBe(0);
  });
});

describe('VoiceEpisodeTracker short pieces that are surely speech (setSure, 2026-12-30)', () => {
  /** Frames of [count, loud, speech probability, peak]. The echo floor is -40. */
  function run(pattern: [number, boolean, number | undefined, number?][], sure = true, peak = -20) {
    const tracker = new VoiceEpisodeTracker();
    tracker.setSure(sure);
    tracker.onset(0, peak, -40);
    let t = 0;
    const hits: SustainedVoice[] = [];
    for (const [frames, loud, prob, framePeak = peak] of pattern) {
      for (let i = 0; i < frames; i += 1) {
        tracker.frame(t, framePeak, loud, prob);
        const s = tracker.sustained();
        if (s !== undefined) hits.push(s);
        t += 20;
      }
    }
    return hits;
  }

  it('40 ms at 0.7 reports once, 20 ms does not', () => {
    expect(
      run([
        [2, true, 0.7],
        [30, false, 0.99],
      ]),
    ).toEqual([{ voiceMs: 40, detectMs: 20, speechProb: 0.7, sure: true, marginDb: 20 }]);
    expect(
      run([
        [1, true, 1],
        [30, false, 1],
      ]),
    ).toEqual([]);
  });

  it('the detector may be sure up to 200 ms after the last loud frame, not 260 ms', () => {
    const late = (quietFrames: number) =>
      run([
        [2, true, 0.6],
        [quietFrames, false, 0.6],
        [1, false, 0.95],
        [10, false, 0.1],
      ]);
    expect(late(9)).toMatchObject([{ voiceMs: 40, detectMs: 220, speechProb: 0.95 }]);
    expect(late(12)).toEqual([]);
  });

  it('sure on the first loud frame is enough once 40 ms came; 0.69 never is', () => {
    expect(
      run([
        [1, true, 0.96],
        [1, true, 0.6],
      ]),
    ).toMatchObject([{ voiceMs: 40, speechProb: 0.96 }]);
    expect(run([[8, true, 0.69]])).toEqual([]);
  });

  it('frames the detector calls not speech do not count', () => {
    expect(
      run([
        [6, true, 0.4],
        [1, true, 0.97],
        [20, false, 0.2],
      ]),
    ).toEqual([]);
  });

  it('needs 12 dB over the echo floor', () => {
    expect(run([[4, true, 0.99]], true, -29)).toEqual([]);
    expect(run([[4, true, 0.99]], true, -28)).toMatchObject([{ marginDb: 12 }]);
  });

  it('a voice that goes on also reports at 200 ms, with the margin', () => {
    expect(run([[12, true, 0.98]])).toEqual([
      { voiceMs: 40, detectMs: 20, speechProb: 0.98, sure: true, marginDb: 20 },
      { voiceMs: 200, detectMs: 180, speechProb: 0.98, marginDb: 20 },
    ]);
  });

  it('is off unless asked for, and never without a speech detector', () => {
    expect(run([[8, true, 0.99]], false)).toEqual([]);
    expect(run([[8, true, undefined]])).toEqual([]);
  });
});

describe('VoiceEpisodeTracker loud scraps of a voice (setLoud, 2026-12-30)', () => {
  /** Frames of [count, peak, speech probability]; the onset comes on the third over -30, floor -40. */
  function run(pattern: [number, number, number | undefined][], floor = -40, loudOn = true) {
    const tracker = new VoiceEpisodeTracker();
    tracker.setSure(true);
    if (loudOn) tracker.setLoud(true);
    let t = 0;
    let inARow = 0;
    const hits: SustainedVoice[] = [];
    for (const [frames, peak, prob] of pattern) {
      for (let i = 0; i < frames; i += 1) {
        const loud = peak > floor + 10;
        inARow = loud ? inARow + 1 : 0;
        if (inARow === 3) tracker.onset(t, peak, floor);
        tracker.frame(t, peak, loud, prob);
        const s = tracker.sustained();
        if (s !== undefined) hits.push(s);
        t += 20;
      }
    }
    return hits;
  }

  it('100 ms reports once, counted from before the onset; 80 ms does not', () => {
    expect(run([[9, -20, 0.4]])).toEqual([
      { voiceMs: 100, detectMs: 40, speechProb: 0.4, loud: true, marginDb: 20 },
    ]);
    expect(run([[4, -20, 0.4]])).toEqual([]);
  });

  it('the 100 ms may come in pieces, but within 300 ms', () => {
    const pieces = (gap: number) =>
      run([
        [3, -20, 0.4],
        [gap, -60, 0.4],
        [2, -20, 0.4],
      ]);
    expect(pieces(10)).toMatchObject([{ loud: true, voiceMs: 100 }]);
    expect(pieces(11)).toEqual([]);
  });

  it('needs -28 dBFS and 15 dB over the echo on each of them', () => {
    expect(run([[9, -28, 0.4]], -50)).toMatchObject([{ loud: true, marginDb: 22 }]);
    expect(run([[9, -29, 0.4]], -50)).toEqual([]);
    expect(run([[9, -20, 0.4]], -35)).toMatchObject([{ loud: true, marginDb: 15 }]);
    expect(run([[9, -20, 0.4]], -34)).toEqual([]);
    expect(
      run([
        [4, -20, 0.4],
        [5, -29, 0.4],
      ]),
    ).toEqual([]);
  });

  it('needs a score of 0.3 on one of them: a knock has none', () => {
    expect(
      run([
        [4, -20, 0.05],
        [1, -20, 0.3],
      ]),
    ).toMatchObject([{ loud: true, speechProb: 0.3 }]);
    expect(run([[15, -10, 0.29]])).toEqual([]);
    expect(run([[15, -10, 0]])).toEqual([]);
    expect(run([[9, -10, undefined]]).filter((hit) => hit.loud)).toEqual([]);
  });

  it('comes before the sure report, never after it', () => {
    expect(
      run([
        [5, -20, 0.4],
        [2, -20, 0.9],
      ]),
    ).toMatchObject([{ loud: true }, { sure: true }]);
    expect(
      run([
        [4, -20, 0.9],
        [4, -20, 0.4],
      ]),
    ).toMatchObject([{ sure: true }]);
  });

  it('is off unless asked for', () => {
    expect(run([[9, -20, 0.4]], -40, false)).toEqual([]);
  });
});
