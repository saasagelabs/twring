import { describe, expect, it } from 'vitest';

import { SAMPLES_PER_FRAME } from '../audio/pcm';
import { FakeTtsProvider } from '../voice/testing';
import type { TtsProvider, TtsSession } from '../voice/types';

import { HOLD_LINE_MAKE_MS, HOLD_LINE_MAX_FRAMES, HoldLine } from './hold-line';
import { ManualScheduler, flushMicrotasks } from './testing';

const audio = (frames: number, level = 1_000) =>
  new Uint8Array(new Int16Array(frames * SAMPLES_PER_FRAME).fill(level).buffer);

function setup(tts: TtsProvider) {
  const scheduler = new ManualScheduler();
  const call = new AbortController();
  const failed: string[] = [];
  const opened: string[] = [];
  const line = new HoldLine({
    tts: (language) => {
      opened.push(language);
      return tts;
    },
    scheduler,
    signal: call.signal,
    onFailed: (reason) => failed.push(reason),
  });
  return { line, scheduler, call, failed, opened };
}

describe('HoldLine (ADR-015)', () => {
  it('is made once per language, and its connection closes', async () => {
    const tts = new FakeTtsProvider();
    const { line, opened, failed } = setup(tts);
    line.prepare('en', 'Yes?');
    line.prepare('en', 'Yes?');
    await flushMicrotasks();
    expect(opened).toEqual(['en']);
    expect(line.frames('en')).toBeUndefined();
    tts.send({ type: 'audio', generationId: 'hold_line', bytes: audio(2.5) });
    tts.send({ type: 'done', generationId: 'hold_line' });
    await flushMicrotasks();
    expect(line.frames('en')).toHaveLength(3);
    expect(tts.closed).toBe(1);
    line.prepare('en', 'Yes?');
    line.prepare('ta', 'சொல்லுங்கள்.');
    expect(opened).toEqual(['en', 'ta']);
    expect(failed).toEqual([]);
  });

  it('leaves out the silence around the word', async () => {
    const tts = new FakeTtsProvider();
    const { line } = setup(tts);
    line.prepare('en', 'Yes?');
    await flushMicrotasks();
    for (const [frames, level] of [
      [4, 0],
      [3, 1_000],
      [2, 50],
      [2, 1_000],
      [6, 100],
    ] as const)
      tts.send({ type: 'audio', generationId: 'hold_line', bytes: audio(frames, level) });
    tts.send({ type: 'done', generationId: 'hold_line' });
    await flushMicrotasks();
    expect(line.frames('en')).toHaveLength(7);
  });

  it('gives up on a voice that never answers, and tries at most twice', async () => {
    const tts = new FakeTtsProvider();
    const { line, scheduler, failed, opened } = setup(tts);
    for (let i = 0; i < 3; i += 1) {
      line.prepare('en', 'Yes?');
      await flushMicrotasks();
      scheduler.advance(HOLD_LINE_MAKE_MS);
      await flushMicrotasks();
    }
    expect(failed).toEqual(['timeout', 'timeout']);
    expect(opened).toHaveLength(2);
    expect(tts.closed).toBe(2);
    expect(line.frames('en')).toBeUndefined();
  });

  it('keeps nothing of an error, an empty line or one far too long', async () => {
    for (const [send, reason] of [
      [
        (tts: FakeTtsProvider) =>
          tts.send({
            type: 'generation_error',
            generationId: 'hold_line',
            error: { code: 'provider_error', recoverable: true },
          }),
        'provider_error',
      ],
      [(tts: FakeTtsProvider) => tts.send({ type: 'done', generationId: 'hold_line' }), 'no_audio'],
      [
        (tts: FakeTtsProvider) =>
          tts.send({
            type: 'audio',
            generationId: 'hold_line',
            bytes: audio(HOLD_LINE_MAX_FRAMES + 1),
          }),
        'too_long',
      ],
    ] as const) {
      const tts = new FakeTtsProvider();
      const { line, failed } = setup(tts);
      line.prepare('en', 'Yes?');
      await flushMicrotasks();
      send(tts);
      await flushMicrotasks();
      expect(failed).toEqual([reason]);
      expect(line.frames('en')).toBeUndefined();
    }
  });

  it('ends quietly with the call, and closes a connection that opens too late', async () => {
    let opened!: (session: TtsSession) => void;
    let closed = 0;
    const { line, call, failed } = setup({
      name: 'slow',
      open: () => new Promise((resolve) => (opened = resolve)),
    });
    line.prepare('en', 'Yes?');
    call.abort();
    await flushMicrotasks();
    opened({
      speak: () => undefined,
      flush: () => undefined,
      cancel: () => undefined,
      close: () => {
        closed += 1;
        return Promise.resolve();
      },
    });
    await flushMicrotasks();
    expect(closed).toBe(1);
    expect(failed).toEqual([]);
    line.prepare('en', 'Yes?');
    expect(line.frames('en')).toBeUndefined();
  });
});
