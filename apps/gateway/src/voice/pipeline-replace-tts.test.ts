import { describe, expect, it } from 'vitest';

import { SAMPLES_PER_FRAME } from '../audio/pcm';
import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import { VoicePipeline } from './pipeline';
import { FakeSttProvider, FakeTtsProvider } from './testing';
import type { TtsEvent, VoiceError } from './types';

const DROP: VoiceError = { code: 'connection_lost', recoverable: true };
const REFUSED: VoiceError = { code: 'auth_failed', recoverable: false };
const audio = (generationId: string): TtsEvent => ({
  type: 'audio',
  generationId,
  bytes: new Uint8Array(new Int16Array(SAMPLES_PER_FRAME).fill(1000).buffer),
});

/** A new voice whose openings the test fails as often as it likes. */
class NewVoice extends FakeTtsProvider {
  failures: VoiceError[] = [];
  override open(onEvent: (event: TtsEvent) => void) {
    this.failNextOpen = this.failures.shift();
    return super.open(onEvent);
  }
}

async function setup(options: { fallback?: boolean; starts?: boolean } = {}) {
  const old = new FakeTtsProvider();
  const next = new NewVoice();
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const fatal: string[] = [];
  const speech: string[] = [];
  let failed = 0;
  const pipeline = new VoicePipeline({
    callId: 'call_aaaaaaaaaaaaaaaaaaaa',
    stt: new FakeSttProvider(),
    tts: old,
    ...(options.fallback === true && {
      fallback: {
        provider: next,
        onFailed: () => (failed += 1),
        unless: (error) => error.code === 'auth_failed',
      },
    }),
    scheduler,
    logger,
    onUserSpeechStarted: () => undefined,
    onUserSpeechDiscarded: () => undefined,
    onUserTurn: () => undefined,
    onCaption: () => undefined,
    onSpeech: (event) => speech.push(event.state),
    playFrames: (frames, callbacks) => {
      if (frames.length > 0) {
        callbacks.onFirstPublished?.();
        callbacks.onLastPublished?.();
      }
      callbacks.onDone?.();
    },
    stopPlayback: () => 0,
    onFatal: (error, which) => fatal.push(`${which} ${error.code}`),
  });
  if (options.starts !== false) await pipeline.start();
  const replace = async () => {
    pipeline.replaceTts(next, () => (failed += 1));
    await flushMicrotasks();
  };
  const say = (text: string) => {
    const id = pipeline.beginSpeech(0);
    pipeline.appendSpeech(id, text);
    pipeline.endSpeech(id);
    return id;
  };
  return {
    ...{ pipeline, old, next, scheduler, logger, fatal, speech, replace, say },
    failed: () => failed,
  };
}

describe('another voice in the middle of a call (ADR-069)', () => {
  it('speaks the next answer in it; the old session is closed', async () => {
    const p = await setup();
    await p.replace();
    const id = p.say('வணக்கம்.');
    expect(p.old.closed).toBe(1);
    expect(p.old.calls).toEqual([]);
    expect(p.next.calls).toEqual([`speak ${id} வணக்கம்.`, `flush ${id}`]);
    expect(p.logger.names()).toContain('tts_replaced');
    expect(p.failed()).toBe(0);
    await p.pipeline.close();
    expect(p.next.closed).toBe(1);
  });

  it('an answer begun before the new voice is open waits for it, and is said once', async () => {
    const p = await setup();
    p.pipeline.replaceTts(p.next, () => undefined);
    const id = p.say('வணக்கம்.');
    expect(p.next.calls).toEqual([]);
    await flushMicrotasks();
    expect(p.next.calls).toEqual([`speak ${id} வணக்கம்.`, `flush ${id}`]);
    p.next.send(audio(id));
    p.next.send({ type: 'done', generationId: id });
    expect(p.speech).toEqual(['playing', 'finished']);
  });

  it('an answer being spoken goes on in the new voice; the old one is not heard again', async () => {
    const p = await setup();
    const id = p.say('One sentence here. And another one.');
    p.old.send(audio(id));
    await p.replace();
    p.old.send(audio(id));
    p.old.send({ type: 'done', generationId: id });
    expect(p.speech).toEqual(['playing']);
    expect(p.next.calls[0]).toMatch(/^speak gen_1 .*And another one\.$/);
    expect(p.next.calls.at(-1)).toBe(`flush ${id}`);
    p.next.send(audio(id));
    p.next.send({ type: 'done', generationId: id });
    expect(p.speech).toEqual(['playing', 'finished']);
  });

  it('an answer whose audio has all arrived is left alone', async () => {
    const p = await setup();
    const id = p.say('Done.');
    p.old.send(audio(id));
    p.old.send({ type: 'done', generationId: id });
    await p.replace();
    expect(p.next.calls).toEqual([]);
    expect(p.speech).toEqual(['playing', 'finished']);
  });

  it('tries a second time after a failed opening', async () => {
    const p = await setup();
    p.next.failures = [DROP];
    await p.replace();
    const id = p.say('வணக்கம்.');
    p.scheduler.advance(250);
    await flushMicrotasks();
    expect(p.next.opens).toBe(2);
    expect(p.next.calls[0]).toBe(`speak ${id} வணக்கம்.`);
    expect(p.failed()).toBe(0);
  });

  it('cannot open twice, even when refused: the old voice is back without the answer', async () => {
    for (const error of [DROP, REFUSED]) {
      const p = await setup();
      const id = p.say('One sentence here.');
      p.old.send(audio(id));
      p.next.failures = [error, error];
      await p.replace();
      p.scheduler.advance(250);
      await flushMicrotasks();
      expect(p.failed()).toBe(1);
      expect(p.old.opens).toBe(2);
      expect(p.old.calls).toEqual([`speak ${id} One sentence here.`, `flush ${id}`]);
      expect(p.speech).toEqual(['playing', 'failed']);
      const next = p.say('And now this.');
      expect(p.old.calls.at(-1)).toBe(`flush ${next}`);
      expect(p.logger.names()).toContain('tts_restored');
      expect(p.fatal).toEqual([]);
    }
  });

  it('refused before it is ever heard: the old voice is back, the call goes on', async () => {
    const p = await setup();
    await p.replace();
    p.next.send({ type: 'error', error: REFUSED });
    await flushMicrotasks();
    expect(p.failed()).toBe(1);
    expect(p.fatal).toEqual([]);
    const id = p.say('Hello.');
    expect(p.old.calls).toContain(`speak ${id} Hello.`);
  });

  it('refused with an answer waiting: back to the old voice before the answer is reported lost', async () => {
    const p = await setup();
    await p.replace();
    p.say('வணக்கம்.');
    const order: string[] = [];
    p.pipeline.replaceTts(p.next, () => order.push(`failed after ${p.speech.length} reports`));
    await flushMicrotasks();
    p.next.send({ type: 'error', error: REFUSED });
    await flushMicrotasks();
    expect(order).toEqual(['failed after 0 reports']);
    expect(p.speech).toEqual(['failed']);
  });

  it('one silent answer: the old voice is back, the call goes on', async () => {
    const p = await setup();
    await p.replace();
    const id = p.say('வணக்கம்.');
    p.next.send({ type: 'generation_error', generationId: id, error: REFUSED });
    await flushMicrotasks();
    expect(p.fatal).toEqual([]);
    expect(p.failed()).toBe(1);
    expect(p.speech).toEqual(['failed']);
    expect(p.old.opens).toBe(2);
    expect(p.old.calls).toEqual([]);
  });

  it('keeps dropping before a sound: the old voice is back, the call goes on', async () => {
    const p = await setup();
    p.pipeline.replaceTts(p.next, () => undefined);
    p.say('வணக்கம்.');
    await flushMicrotasks();
    for (let i = 0; i < 6 && p.old.opens === 1; i += 1) {
      p.next.send({ type: 'error', error: DROP });
      p.scheduler.advance(3_000);
      await flushMicrotasks();
    }
    expect(p.old.opens).toBe(2);
    expect(p.old.calls).toEqual([]);
    expect(p.fatal).toEqual([]);
  });

  it('once heard it is the call’s voice: a drop reopens it, a refusal goes back to the old one', async () => {
    const p = await setup();
    await p.replace();
    const id = p.say('வணக்கம்.');
    p.next.send(audio(id));
    p.next.send({ type: 'done', generationId: id });
    p.next.send({ type: 'error', error: DROP });
    p.scheduler.advance(250);
    await flushMicrotasks();
    expect(p.next.opens).toBe(2);
    expect(p.old.opens).toBe(1);
    p.next.send({ type: 'error', error: REFUSED });
    await flushMicrotasks();
    expect(p.fatal).toEqual([]);
    expect(p.failed()).toBe(1);
    expect(p.old.opens).toBe(2);
    // There is no third voice.
    p.old.send({ type: 'error', error: REFUSED });
    expect(p.fatal).toEqual(['tts auth_failed']);
  });

  it('replaced while the old voice was reconnecting: only the new one opens', async () => {
    const p = await setup();
    p.old.send({ type: 'error', error: DROP });
    await p.replace();
    p.scheduler.advance(5_000);
    await flushMicrotasks();
    expect(p.old.opens).toBe(1);
    expect(p.next.opens).toBe(1);
  });

  describe('and back again (undo)', () => {
    it('an answer in progress goes on in the first voice, once', async () => {
      const p = await setup();
      await p.replace();
      const id = p.say('One sentence here. And another one.');
      p.next.send(audio(id));
      p.pipeline.undoReplaceTts();
      await flushMicrotasks();
      p.next.send(audio(id));
      expect(p.next.closed).toBe(1);
      expect(p.old.calls[0]).toMatch(/^speak gen_1 .*And another one\.$/);
      p.old.send(audio(id));
      p.old.send({ type: 'done', generationId: id });
      expect(p.speech).toEqual(['playing', 'finished']);
      expect(p.failed()).toBe(0);
      // A drop after it reopens the first voice.
      p.old.send({ type: 'error', error: DROP });
      p.scheduler.advance(250);
      await flushMicrotasks();
      expect([p.old.opens, p.next.opens]).toEqual([3, 1]);
    });

    it('the voice it left is no way out once the first one is open', async () => {
      const p = await setup();
      await p.replace();
      p.pipeline.undoReplaceTts();
      await flushMicrotasks();
      p.old.send({ type: 'error', error: REFUSED });
      await flushMicrotasks();
      expect(p.next.opens).toBe(1);
      expect(p.fatal).toEqual(['tts auth_failed']);
    });

    it('and to the new voice again, which still has a way out', async () => {
      const p = await setup();
      await p.replace();
      p.pipeline.undoReplaceTts();
      await flushMicrotasks();
      await p.replace();
      p.next.send({ type: 'error', error: REFUSED });
      await flushMicrotasks();
      expect(p.failed()).toBe(1);
      expect([p.old.opens, p.next.opens]).toEqual([3, 2]);
      expect(p.fatal).toEqual([]);
    });

    it('while the new voice is still failing to open: it is not tried again', async () => {
      const p = await setup();
      p.next.failures = [DROP, DROP];
      await p.replace();
      p.pipeline.undoReplaceTts();
      p.scheduler.advance(5_000);
      await flushMicrotasks();
      expect([p.old.opens, p.next.opens]).toEqual([2, 1]);
      expect(p.failed()).toBe(0);
      const id = p.say('Hello.');
      expect(p.old.calls).toContain(`speak ${id} Hello.`);
    });

    it('the first voice cannot open: the present one goes on with the answer', async () => {
      const p = await setup();
      await p.replace();
      const id = p.say('Hello.');
      const open = p.old.open.bind(p.old);
      p.old.open = (onEvent) => {
        p.old.failNextOpen = REFUSED;
        return open(onEvent);
      };
      p.pipeline.undoReplaceTts();
      await flushMicrotasks();
      p.scheduler.advance(250);
      await flushMicrotasks();
      expect(p.next.opens).toBe(2);
      expect(p.next.calls.at(-1)).toBe(`flush ${id}`);
      expect(p.fatal).toEqual([]);
      expect(p.speech).toEqual([]);
    });
  });

  it('a call that ended opens nothing, and closes a voice that was still opening', async () => {
    const p = await setup();
    p.pipeline.replaceTts(p.next, () => undefined);
    await p.pipeline.close();
    await flushMicrotasks();
    expect(p.next.closed).toBe(1);
    await p.replace();
    expect(p.next.opens).toBe(1);
    expect(p.failed()).toBe(0);
  });
});

describe('a first voice with another to fall back to (ADR-069)', () => {
  const GONE: VoiceError = { code: 'provider_error', recoverable: false };

  it('goes over when the first is gone for good, once', async () => {
    const p = await setup({ fallback: true });
    p.old.send({ type: 'error', error: GONE });
    await flushMicrotasks();
    expect(p.failed()).toBe(1);
    expect(p.fatal).toEqual([]);
    const id = p.say('Hello.');
    expect(p.next.calls).toEqual([`speak ${id} Hello.`, `flush ${id}`]);
    p.next.send({ type: 'error', error: GONE });
    expect(p.fatal).toEqual(['tts provider_error']);
    expect(p.failed()).toBe(1);
  });

  it('an error it is not meant for ends the call, at the start and later', async () => {
    const later = await setup({ fallback: true });
    later.old.send({ type: 'error', error: REFUSED });
    expect(later.fatal).toEqual(['tts auth_failed']);
    const start = await setup({ fallback: true, starts: false });
    start.old.failNextOpen = REFUSED;
    await expect(start.pipeline.start()).rejects.toThrow();
    expect([later.next.opens, start.next.opens, later.failed(), start.failed()]).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('starts in the second voice when the first cannot open', async () => {
    const p = await setup({ fallback: true, starts: false });
    p.old.failNextOpen = GONE;
    await p.pipeline.start();
    p.say('Hello.');
    expect(p.next.calls).toHaveLength(2);
    expect(p.failed()).toBe(1);
    await p.pipeline.close();
    expect(p.next.closed).toBe(1);
  });

  it('a first voice that hangs is tried twice, so the phone is still waiting', async () => {
    const p = await setup({ fallback: true, starts: false });
    const open = p.old.open.bind(p.old);
    p.old.open = (onEvent) => {
      p.old.failNextOpen = { code: 'connection_lost', recoverable: true };
      return open(onEvent);
    };
    const started = p.pipeline.start();
    for (let i = 0; i < 5; i += 1) {
      await flushMicrotasks();
      p.scheduler.advance(250);
    }
    await started;
    expect([p.old.opens, p.next.opens, p.failed()]).toEqual([2, 1, 1]);
    await p.pipeline.close();
  });

  it('one drop reconnects the first voice', async () => {
    const p = await setup({ fallback: true });
    p.old.send({ type: 'error', error: DROP });
    p.scheduler.advance(5_000);
    await flushMicrotasks();
    expect([p.old.opens, p.next.opens, p.failed()]).toEqual([2, 0, 0]);
  });
});
