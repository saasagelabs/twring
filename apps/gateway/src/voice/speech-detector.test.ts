import { describe, expect, it } from 'vitest';

import { SAMPLES_PER_FRAME } from '../audio/pcm';
import { Downsampler48To16 } from '../audio/resample';
import { createSpeechDetector, type SpeechModel } from './speech-detector';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A model that records each run and resolves only when the test says so. */
function manualModel() {
  const runs: {
    input: Float32Array;
    state: Float32Array;
    resolve: (p: number) => void;
    reject: (e: Error) => void;
  }[] = [];
  let active = 0;
  let maxActive = 0;
  const model: SpeechModel = {
    run: (input, state) =>
      new Promise((resolve, reject) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        runs.push({
          input: input.slice(),
          state,
          resolve: (probability) => {
            active -= 1;
            resolve({ probability, state: new Float32Array(256).fill(runs.length) });
          },
          reject: (error: Error) => {
            active -= 1;
            reject(error);
          },
        });
      }),
  };
  return { model, runs, maxActive: () => maxActive };
}

const frame = (value: number) => new Int16Array(SAMPLES_PER_FRAME).fill(value);

describe('createSpeechDetector', () => {
  it('runs one 512-sample window per 32 ms, carrying the remainder', async () => {
    const { model, runs } = manualModel();
    const detector = createSpeechDetector(model);
    detector.push(frame(1000));
    expect(runs).toHaveLength(0); // 320 samples at 16 kHz
    detector.push(frame(1000));
    detector.push(frame(1000));
    // 960 samples: one window ran, 448 carried.
    expect(runs).toHaveLength(1);
    expect(runs[0]!.input).toHaveLength(576);
    runs[0]!.resolve(0.2);
    await flush();
    expect(runs).toHaveLength(1);
    detector.push(frame(1000)); // 448 + 320: the second window
    expect(runs).toHaveLength(2);
  });

  it('feeds 64 zeros of context first, then the last 64 samples of the previous window', async () => {
    const { model, runs } = manualModel();
    const detector = createSpeechDetector(model);
    const pushed: number[] = [];
    const reference = new Downsampler48To16();
    for (let i = 0; i < 6; i += 1) {
      const f = frame(1000 * (i + 1));
      pushed.push(...reference.process(f));
      detector.push(f);
    }
    expect(runs).toHaveLength(1);
    expect(Array.from(runs[0]!.input.slice(0, 64))).toEqual(new Array(64).fill(0));
    // int16 scaled to [-1, 1] by /32768.
    expect(runs[0]!.input[64]).toBeCloseTo(pushed[0]! / 32768, 6);
    expect(runs[0]!.state).toEqual(new Float32Array(256));
    runs[0]!.resolve(0.3);
    await flush();
    expect(detector.probability()).toBe(0.3);
    expect(runs).toHaveLength(2);
    expect(Array.from(runs[1]!.input.slice(0, 64))).toEqual(
      Array.from(runs[0]!.input.slice(576 - 64)),
    );
    expect(runs[1]!.input[64]).toBeCloseTo(pushed[512]! / 32768, 6);
    // The state the first run returned goes into the second.
    expect(runs[1]!.state).toEqual(new Float32Array(256).fill(1));
  });

  it('never runs two windows at once', async () => {
    const { model, runs, maxActive } = manualModel();
    const detector = createSpeechDetector(model, { maxPending: 100 });
    for (let i = 0; i < 30; i += 1) detector.push(frame(500));
    for (let i = 0; i < 20 && runs.length > i; i += 1) {
      runs[i]!.resolve(0.1);
      await flush();
    }
    expect(runs.length).toBeGreaterThan(5);
    expect(maxActive()).toBe(1);
  });

  it('drops the oldest waiting windows past maxPending', async () => {
    const { model, runs } = manualModel();
    const detector = createSpeechDetector(model, { maxPending: 2 });
    // 30 frames = 9000 samples at 16 kHz = 17 windows: one runs, 16 wait, 2 are kept.
    for (let i = 0; i < 30; i += 1) detector.push(frame(100 * (i + 1)));
    expect(runs).toHaveLength(1);
    for (let i = 0; i < 5 && runs.length > i; i += 1) {
      runs[i]!.resolve(0.1);
      await flush();
    }
    expect(runs).toHaveLength(3);
    // Context still comes from the window that actually ran before.
    expect(Array.from(runs[1]!.input.slice(0, 64))).toEqual(
      Array.from(runs[0]!.input.slice(576 - 64)),
    );
  });

  it('on the first error: onError once, no probability, no more runs', async () => {
    const { model, runs } = manualModel();
    const errors: unknown[] = [];
    const detector = createSpeechDetector(model, { onError: (e) => errors.push(e) });
    for (let i = 0; i < 6; i += 1) detector.push(frame(500));
    runs[0]!.resolve(0.8);
    await flush();
    expect(detector.probability()).toBe(0.8);
    runs[1]!.reject(new Error('boom'));
    await flush();
    expect(errors).toHaveLength(1);
    expect(detector.probability()).toBeUndefined();
    for (let i = 0; i < 6; i += 1) detector.push(frame(500));
    await flush();
    expect(runs).toHaveLength(2);
  });

  it('ignores a late result after close, and is undefined before the first result', async () => {
    const { model, runs } = manualModel();
    const detector = createSpeechDetector(model);
    for (let i = 0; i < 3; i += 1) detector.push(frame(500));
    expect(detector.probability()).toBeUndefined();
    detector.close();
    runs[0]!.resolve(0.9);
    await flush();
    expect(detector.probability()).toBeUndefined();
    detector.push(frame(500));
    detector.push(frame(500));
    expect(runs).toHaveLength(1);
  });
});

describe('createSpeechDetector edge cases', () => {
  it('keeps state and context per detector when two calls share one model', async () => {
    const { model, runs } = manualModel();
    const a = createSpeechDetector(model);
    const b = createSpeechDetector(model);
    for (let i = 0; i < 3; i += 1) a.push(frame(16384));
    runs[0]!.resolve(0.9);
    await flush();
    for (let i = 0; i < 3; i += 1) b.push(frame(-8192));
    expect(runs).toHaveLength(2);
    // b starts from zero state and zero context, untouched by a's run.
    expect(Array.from(runs[1]!.state).every((v) => v === 0)).toBe(true);
    expect(Array.from(runs[1]!.input.subarray(0, 64)).every((v) => v === 0)).toBe(true);
    expect(b.probability()).toBeUndefined();
    expect(a.probability()).toBe(0.9);
  });

  it('close while a run is in flight: no further runs, result ignored', async () => {
    const { model, runs } = manualModel();
    const detector = createSpeechDetector(model);
    for (let i = 0; i < 6; i += 1) detector.push(frame(1000));
    expect(runs).toHaveLength(1);
    detector.close();
    detector.push(frame(1000));
    runs[0]!.resolve(0.8);
    await flush();
    expect(runs).toHaveLength(1);
    expect(detector.probability()).toBeUndefined();
  });

  it('handles odd and empty push sizes without losing samples', () => {
    const { model, runs } = manualModel();
    const detector = createSpeechDetector(model);
    detector.push(new Int16Array(0));
    // 1536 samples at 48k in odd pieces = 512 at 16k: exactly one window.
    for (const n of [1, 2, 7, 500, 1026]) detector.push(new Int16Array(n).fill(1000));
    expect(runs).toHaveLength(1);
  });

  it('a model that throws synchronously does not throw out of push', async () => {
    const errors: unknown[] = [];
    const model: SpeechModel = {
      run: () => {
        throw new Error('boom');
      },
    };
    const detector = createSpeechDetector(model, { onError: (e) => errors.push(e) });
    expect(() => {
      for (let i = 0; i < 6; i += 1) detector.push(frame(1000));
    }).not.toThrow();
    await flush();
    expect(errors).toHaveLength(1);
    expect(detector.probability()).toBeUndefined();
  });

  it('a failure mid-call after good results goes undefined', async () => {
    const { model, runs } = manualModel();
    const errors: unknown[] = [];
    const detector = createSpeechDetector(model, { onError: (e) => errors.push(e) });
    for (let i = 0; i < 3; i += 1) detector.push(frame(1000));
    runs[0]!.resolve(0.7);
    await flush();
    expect(detector.probability()).toBe(0.7);
    for (let i = 0; i < 2; i += 1) detector.push(frame(1000));
    runs[1]!.reject(new Error('ort'));
    await flush();
    expect(detector.probability()).toBeUndefined();
    for (let i = 0; i < 6; i += 1) detector.push(frame(1000));
    expect(runs).toHaveLength(2);
    expect(errors).toHaveLength(1);
  });
});
