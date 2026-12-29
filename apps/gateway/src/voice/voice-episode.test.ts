import { describe, expect, it } from 'vitest';

import { ManualScheduler } from '../calls/testing';
import { CallerVoiceDiagnostics, VoiceEpisodeTracker } from './voice-episode';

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
      [5, true, 0.8],
    ]);
    expect(hits).toEqual([]);
    expect(tracker.voiceMs()).toBe(300);
  });

  it('loud speech pauses at 200 ms, with the probability', () => {
    const { hits } = run([[20, true, 0.89]]);
    expect(hits).toEqual([{ voiceMs: 200, detectMs: 180, speechProb: 0.89 }]);
  });

  it('speech the VAD is sure of reports at 100 ms, then once more at 200 ms', () => {
    const { hits } = run([[20, true, 0.9]]);
    expect(hits).toEqual([
      { voiceMs: 100, detectMs: 80, speechProb: 0.9, sure: true },
      { voiceMs: 200, detectMs: 180, speechProb: 0.9 },
    ]);
  });

  // The owner's staging call of 2026-12-30: pieces of voice the agent talked over.
  it('the pieces of 120 and 180 ms the VAD was 0.99 and 0.97 sure of report', () => {
    expect(
      run([
        [1, true, 0.2],
        [6, true, 0.99],
        [60, false, 0.3],
      ]).hits,
    ).toEqual([{ voiceMs: 100, detectMs: 100, speechProb: 0.99, sure: true }]);
    expect(
      run([
        [9, true, 0.97],
        [60, false, 0.2],
      ]).hits,
    ).toHaveLength(1);
  });

  it('the pieces of 60 ms at 0.65 and 20 ms at 0.66 still do not', () => {
    expect(
      run([
        [1, true, 0.3],
        [3, true, 0.65],
        [60, false, 0.4],
      ]).hits,
    ).toEqual([]);
    expect(
      run([
        [1, true, 0.66],
        [60, false, 0.4],
      ]).hits,
    ).toEqual([]);
  });

  it('a VAD that is sure only just after the piece still reports it, within the gap', () => {
    expect(
      run([
        [5, true, 0.6],
        [2, false, 0.95],
      ]).hits,
    ).toEqual([{ voiceMs: 100, detectMs: 100, speechProb: 0.95, sure: true }]);
    expect(
      run([
        [5, true, 0.6],
        [4, false, 0.6],
        [10, false, 0.95],
      ]).hits,
    ).toEqual([]);
  });

  it('one sure frame is enough, once 100 ms counted as speech', () => {
    expect(
      run([
        [5, true, 0.55],
        [1, true, 0.9],
      ]).hits,
    ).toEqual([{ voiceMs: 120, detectMs: 100, speechProb: 0.9, sure: true }]);
  });

  it('a loud click the VAD calls not speech never reports, however sure it gets later', () => {
    expect(
      run([
        [8, true, 0.05],
        [40, false, 0.95],
      ]).hits,
    ).toEqual([]);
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
