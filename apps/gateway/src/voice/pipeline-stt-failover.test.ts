import { describe, expect, it } from 'vitest';

import { SAMPLES_PER_FRAME } from '../audio/pcm';
import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import { createFailoverStt } from './failover-stt';
import { VoicePipeline } from './pipeline';
import { FakeSttProvider, FakeTtsProvider } from './testing';
import type { VoiceError } from './types';

async function started(own = false) {
  const deepgram = new FakeSttProvider('deepgram-flux');
  const cartesia = new FakeSttProvider('cartesia-ink-whisper');
  const stt = createFailoverStt(
    [
      { id: 'deepgram', vendor: 'deepgram', provider: deepgram },
      { id: 'cartesia', vendor: 'cartesia', provider: cartesia },
    ],
    {
      onFailover: () => undefined,
      ...(own && { failsOver: (e: VoiceError) => e.code !== 'auth_failed' }),
    },
  );
  const scheduler = new ManualScheduler();
  const fatal: unknown[] = [];
  const turns: string[] = [];
  const pipeline = new VoicePipeline({
    callId: 'call_aaaaaaaaaaaaaaaaaaaa',
    stt,
    tts: new FakeTtsProvider(),
    scheduler,
    logger: recordingLogger(),
    onUserSpeechStarted: () => undefined,
    onUserSpeechDiscarded: () => undefined,
    onUserTurn: (text) => turns.push(text),
    onCaption: () => undefined,
    onSpeech: () => undefined,
    playFrames: () => undefined,
    stopPlayback: () => 0,
    onFatal: (error) => fatal.push(error),
  });
  await pipeline.start();
  const frames = (count: number) => {
    for (let i = 0; i < count; i += 1) pipeline.pushCallerAudio(new Int16Array(SAMPLES_PER_FRAME));
  };
  return { deepgram, cartesia, scheduler, pipeline, frames, fatal, turns };
}

describe('hearing failover inside a call', () => {
  it('a mid-call refusal moves to Cartesia without ending the call; the gap audio follows', async () => {
    const t = await started();
    t.deepgram.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    t.frames(10);
    t.scheduler.advance(250);
    await flushMicrotasks();
    expect(t.fatal).toEqual([]);
    expect(t.cartesia.opens).toBe(1);
    expect(t.cartesia.samplesReceived).toBe(10 * 320);
    t.cartesia.send({ type: 'speech_started', turnIndex: 0 });
    t.cartesia.send({ type: 'turn_ended', turnIndex: 0, text: 'still here' });
    await flushMicrotasks();
    expect(t.turns).toEqual(['still here']);
    await t.pipeline.close();
  });

  it('an own-key refusal still ends the call so the phone can say the key was refused', async () => {
    const t = await started(true);
    t.deepgram.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    await flushMicrotasks();
    expect(t.fatal).toHaveLength(1);
    expect(t.cartesia.opens).toBe(0);
    await t.pipeline.close();
  });
});
