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
