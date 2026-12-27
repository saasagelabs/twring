import type { TwringAgentAdapter } from '@twring/agent-adapter';
import type { UserTurn } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { SAMPLES_PER_FRAME } from '../audio/pcm';
import { LINES } from '../conversation/lines';
import { LanguageDetectGate, createDetectingStt } from '../voice/detecting-stt';
import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import { CallRuntime } from './runtime';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

const GREETING = 'hello there my good friend';
const TAMIL = 'எனக்கு நாளைக்கு சென்னையில் மழை பெய்யுமா சொல்லு';
const NONSENSE = 'yenaku nalaiku chennai';
const bytes = (ms: number) => new Uint8Array(new Int16Array(24 * ms).fill(500).buffer);

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await flushMicrotasks();
}

/** An agent that answers every turn at once with two sentences. */
function agent(answer: string) {
  const heard: string[] = [];
  const adapter: TwringAgentAdapter = {
    name: 'answering',
    capabilities: {
      streamingText: true,
      cancellation: true,
      resumableStream: false,
      activityEvents: false,
      toolEvents: false,
      approvals: false,
      conversationResume: false,
      serverInitiatedCalls: false,
    },
    connect: () => Promise.resolve(),
    async *sendTurn(turn: UserTurn) {
      heard.push(turn.text);
      await Promise.resolve();
      const base = { turn_id: turn.turnId };
      yield {
        ...base,
        event_id: 'a',
        seq: 1,
        type: 'text.delta',
        message_id: 'm',
        delta: answer,
      };
      yield { ...base, event_id: 'b', seq: 2, type: 'done', status: 'completed' };
    },
    cancelTurn: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  return { adapter, heard };
}

/** A real runtime, pipeline and controller; only the providers and the room are fake. */
async function call({ voiceFails = false } = {}) {
  const transport = new FakeTransport();
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const english = new FakeSttProvider('english');
  const listener = new FakeSttProvider('listener');
  const oldVoice = new FakeTtsProvider();
  const newVoice = new FakeTtsProvider();
  const { adapter, heard } = agent('First sentence of it. Second sentence of it.');
  const ended: string[] = [];
  const runtime = new CallRuntime({
    callId: 'call_aaaaaaaaaaaaaaaaaaaa',
    transport,
    audioMode: 'repeat',
    createAgent: () => Promise.resolve(adapter),
    maxDurationMs: 3_700_000,
    minutes: { ms: 120_000, reason: 'minutes_used_up' },
    scheduler,
    logger,
    voice: {
      stt: createDetectingStt({
        english,
        detector: listener,
        onMainKey: () => true,
        gate: new LanguageDetectGate(() => scheduler.now()),
        scheduler,
        logger,
        hearingIn: () => new FakeSttProvider('tamil'),
      }),
      tts: oldVoice,
    },
    ttsForLanguage: () => {
      if (voiceFails) throw new Error('no voice');
      return newVoice;
    },
    onEnded: ({ reason }) => ended.push(reason),
  });
  await runtime.start();
  transport.emit({ type: 'caller_joined' });
  await settle();

  const tagged = (text: string, language: string) => {
    const words = text.split(' ').length;
    return { codes: [language], words, byCode: { [language]: words } };
  };
  const confidence = { mean: 0.96, min: 0.9, lowWords: 0 };
  const hear = {
    start: (index: number) => {
      english.send({ type: 'speech_started', turnIndex: index });
      listener.send({ type: 'speech_started', turnIndex: index });
    },
    english: (index: number, text: string, type: 'partial' | 'turn_ended' = 'turn_ended') =>
      english.send({ type, turnIndex: index, text }),
    listener: (index: number, text: string, language: string, type: 'partial' | 'turn_ended') =>
      listener.send({
        type,
        turnIndex: index,
        text,
        languages: tagged(text, language),
        ...(type === 'turn_ended' && { confidence }),
      }),
  };
  /** The voice finishes the answer it was last given, and it plays out. */
  const finishAnswer = async (voice: FakeTtsProvider) => {
    const generationId = voice.calls
      .filter((c) => c.startsWith('speak '))
      .at(-1)!
      .split(' ')[1]!;
    voice.send({ type: 'audio', generationId, bytes: bytes(100) });
    voice.send({ type: 'done', generationId });
    await settle();
    scheduler.advance(10_000);
    await settle();
  };
  const greet = async () => {
    hear.start(0);
    hear.english(0, GREETING);
    hear.listener(0, GREETING, 'en', 'turn_ended');
    scheduler.advance(1_500);
    await settle();
    await finishAnswer(oldVoice);
  };
  return {
    ...{ runtime, transport, scheduler, logger, english, listener, oldVoice, newVoice, heard },
    ...{ ended, hear, greet, finishAnswer },
  };
}

/** The Tamil sentence, as both models hear it; one of them ends its turn first. */
async function tamil(c: Awaited<ReturnType<typeof call>>, first: 'listener' | 'english') {
  c.hear.start(1);
  c.scheduler.advance(1_000);
  c.hear.english(1, NONSENSE, 'partial');
  c.hear.listener(1, 'எனக்கு நாளைக்கு சென்னையில் மழை', 'ta', 'partial');
  c.scheduler.advance(500);
  if (first === 'english') {
    c.hear.english(1, NONSENSE);
    c.scheduler.advance(300);
    await settle();
    expect(c.heard).toEqual([GREETING]);
  }
  c.hear.listener(1, TAMIL, 'ta', 'turn_ended');
  c.hear.english(1, NONSENSE);
  await settle();
  c.scheduler.advance(1_500);
  await settle();
}

/** The voice is given Twring's own line about the last minute, once that is due. */
async function lastMinute(c: Awaited<ReturnType<typeof call>>, voice: FakeTtsProvider) {
  await c.finishAnswer(voice);
  c.scheduler.advance(60_000);
  await settle();
  return voice.calls.join(' ');
}

describe('a call that switches to Tamil (ADR-069)', () => {
  for (const first of ['listener', 'english'] as const) {
    it(`the agent gets the greeting and the Tamil sentence, once each (${first} first)`, async () => {
      const c = await call();
      await c.greet();
      expect(c.heard).toEqual([GREETING]);
      await tamil(c, first);
      expect(c.heard).toEqual([GREETING, TAMIL]);
      // Its answer is spoken by the new voice.
      expect(c.newVoice.calls.join(' ')).toContain('First sentence of it.');
      expect(c.oldVoice.closed).toBe(1);
      expect(c.english.closed).toBe(1);

      // And the call goes on: the next turn, from the second listener alone.
      await c.finishAnswer(c.newVoice);
      c.listener.send({ type: 'speech_started', turnIndex: 2 });
      c.hear.listener(2, 'அப்புறம் ஞாயிற்றுக்கிழமை எப்படி இருக்கும்', 'ta', 'turn_ended');
      c.scheduler.advance(1_500);
      await settle();
      expect(c.heard.slice(2)).toEqual(['அப்புறம் ஞாயிற்றுக்கிழமை எப்படி இருக்கும்']);
      await c.runtime.end('hangup');
      expect(JSON.stringify(c.logger.events)).not.toMatch(/\p{Script=Tamil}/u);
    });
  }

  it('Twring’s own lines are Tamil after it', async () => {
    const c = await call();
    await c.greet();
    await tamil(c, 'listener');
    expect(await lastMinute(c, c.newVoice)).toContain(LINES.ta.minuteLeft);
    await c.runtime.end('hangup');
  });

  it('an answer to the English words is being spoken when it switches: it goes on in the new voice', async () => {
    const c = await call();
    await c.greet();
    c.hear.start(1);
    c.hear.english(1, `${NONSENSE} mazhai peyuma sollu`);
    c.scheduler.advance(1_500);
    await settle();
    expect(c.heard).toHaveLength(2);
    const id = c.oldVoice.calls
      .filter((line) => line.startsWith('speak '))
      .at(-1)!
      .split(' ')[1]!;
    c.oldVoice.send({ type: 'audio', generationId: id, bytes: bytes(200) });
    await settle();
    c.hear.listener(1, TAMIL, 'ta', 'turn_ended');
    await settle();
    // Asked once; the rest of the answer is heard, and nothing is sent again.
    expect(c.heard).toHaveLength(2);
    expect(c.newVoice.calls.join(' ')).toContain('Second sentence of it.');
    const decision = c.logger.events.find((e) => e.fields.event === 'lang_decision')!.fields;
    expect(decision).toMatchObject({ first_turn: 'kept', shadow: false });
    await c.finishAnswer(c.newVoice);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('no voice for it: the call goes on in English, with the English words', async () => {
    const c = await call({ voiceFails: true });
    await c.greet();
    await tamil(c, 'listener');
    expect(c.heard).toEqual([GREETING, NONSENSE]);
    expect(c.oldVoice.closed).toBe(0);
    expect(c.logger.names()).toContain('lang_switch_rolled_back');
    expect(await lastMinute(c, c.oldVoice)).toContain(LINES.en.minuteLeft);
    await c.runtime.end('hangup');
  });

  it('the new voice never opens: the old voice and the English lines come back', async () => {
    const c = await call();
    await c.greet();
    const refused = { code: 'auth_failed', recoverable: false } as const;
    const open = c.newVoice.open.bind(c.newVoice);
    c.newVoice.open = (onEvent) => {
      c.newVoice.failNextOpen = refused;
      return open(onEvent);
    };
    await tamil(c, 'listener');
    expect(c.newVoice.opens).toBe(2);
    expect(c.heard).toEqual([GREETING, TAMIL]);
    expect(c.oldVoice.opens).toBe(2);
    expect(c.oldVoice.calls.at(-1)).toMatch(/^flush /);
    expect(c.logger.events.map((e) => e.fields)).toContainEqual(
      expect.objectContaining({ event: 'lang_switch_rolled_back', reason_code: 'voice' }),
    );
    expect(await lastMinute(c, c.oldVoice)).toContain(LINES.en.minuteLeft);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('bills the caller’s audio once, whichever session heard it', async () => {
    const c = await call();
    const second = () => {
      for (let i = 0; i < 50; i += 1) c.transport.frame(new Int16Array(SAMPLES_PER_FRAME));
    };
    second();
    await c.greet();
    await tamil(c, 'listener');
    const before = c.listener.samplesReceived;
    const englishBefore = c.english.samplesReceived;
    second();
    expect(c.english.samplesReceived).toBe(englishBefore);
    expect(c.listener.samplesReceived - before).toBe(16_000);
    await c.runtime.end('hangup');
    const usage = c.logger.events.find((e) => e.fields.event === 'call_usage')!.fields;
    const billed = (englishBefore + c.listener.samplesReceived - before) / 16_000;
    expect(usage.stt_audio_s).toBeCloseTo(billed, 1);
    expect(usage.detect_audio_s).toBeCloseTo(before / 16_000, 1);
  });
});
