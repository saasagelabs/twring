import type { TwringAgentAdapter } from '@twring/agent-adapter';
import type { UserTurn } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { SAMPLES_PER_FRAME } from '../audio/pcm';
import { createTtsRouter } from '../agents/tts-router';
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

type Step = { text: string } | { wait: Promise<void> } | { approval: string };

/** An agent that answers every turn at once: with `answer`, or as `steps` says for that turn. */
function agent(answer: string, steps: Step[][] = []) {
  const heard: string[] = [];
  const decisions: string[] = [];
  const answered = new Map<string, () => void>();
  const adapter: TwringAgentAdapter = {
    name: 'answering',
    capabilities: {
      streamingText: true,
      cancellation: true,
      resumableStream: false,
      activityEvents: false,
      toolEvents: false,
      approvals: true,
      conversationResume: false,
      serverInitiatedCalls: false,
    },
    connect: () => Promise.resolve(),
    async *sendTurn(turn: UserTurn) {
      heard.push(turn.text);
      await Promise.resolve();
      let seq = 0;
      const next = () => ({ turn_id: turn.turnId, event_id: `e${(seq += 1)}`, seq });
      for (const step of steps[heard.length - 1] ?? [{ text: answer }]) {
        if ('wait' in step) await step.wait;
        else if ('text' in step)
          yield { ...next(), type: 'text.delta', message_id: 'm', delta: step.text };
        else {
          const decided = new Promise<void>((resolve) => answered.set(step.approval, resolve));
          yield {
            ...next(),
            type: 'approval.required',
            approval_id: step.approval,
            action: 'delete_files',
            title: 'Delete files',
          };
          await decided;
        }
      }
      yield { ...next(), type: 'done', status: 'completed' };
    },
    decideApproval: (_turnId, id, decision) => {
      decisions.push(`${id} ${decision}`);
      answered.get(id)?.();
      return Promise.resolve();
    },
    cancelTurn: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  return { adapter, heard, decisions };
}

/** A real runtime, pipeline and controller; only the providers and the room are fake. */
async function call({
  voiceFails = false,
  answer = 'First sentence of it. Second sentence of it.',
  steps = [] as Step[][],
  routed = false,
  /** The call begins in Tamil, with an English voice for when that one is lost. */
  inTamil = false,
  refused = false,
} = {}) {
  const transport = new FakeTransport();
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const english = new FakeSttProvider('english');
  const listener = new FakeSttProvider('listener');
  const oldVoice = new FakeTtsProvider();
  const newVoice = new FakeTtsProvider();
  if (refused) newVoice.failNextOpen = { code: 'auth_failed', recoverable: false };
  /** The English voice a routed Cartesia one fails over to in every other call. */
  const backup = new FakeTtsProvider();
  const router = createTtsRouter({
    deepgram: { apiKey: 'dg', ttsModel: 'flux-haley-en' },
    cartesia: { apiKey: 'ct', ttsModel: 'sonic-3.6' },
    createDeepgram: () => backup,
    createCartesia: () => newVoice,
  });
  const { adapter, heard, decisions } = agent(answer, steps);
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
      tts: inTamil ? newVoice : oldVoice,
    },
    ...(inTamil && {
      language: 'ta' as const,
      englishTts: {
        provider: oldVoice,
        unless: () => false,
      },
    }),
    ttsForLanguage: (language) => {
      if (voiceFails) throw new Error('no voice');
      if (routed) return router.forCall('flux-haley-en', { language }, { noBackup: true });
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
    ...{ ended, hear, greet, finishAnswer, decisions, backup },
  };
}

/** What the voice was given to say, line by line. */
const spoken = (voice: FakeTtsProvider) =>
  voice.calls.flatMap((line) => /^speak \S+ (.*)$/s.exec(line)?.[1] ?? []);

/** The new voice is refused each time it opens. */
function refuse(voice: FakeTtsProvider) {
  const open = voice.open.bind(voice);
  voice.open = (onEvent) => {
    voice.failNextOpen = { code: 'auth_failed', recoverable: false };
    return open(onEvent);
  };
}

type Call = Awaited<ReturnType<typeof call>>;
const reverted = (c: Call) => c.logger.events.filter((e) => e.fields.event === 'lang_reverted');

/** After the switch the second listener is the call's hearing. */
async function say(c: Call, index: number, text: string, language = 'en') {
  c.listener.send({ type: 'speech_started', turnIndex: index });
  c.hear.listener(index, text, language, 'partial');
  c.hear.listener(index, text, language, 'turn_ended');
  await settle();
  c.scheduler.advance(1_500);
  await settle();
}

/** The voice makes a first sound of the answer it was last given. */
async function sound(voice: FakeTtsProvider) {
  const generationId = voice.calls
    .filter((line) => line.startsWith('speak '))
    .at(-1)!
    .split(' ')[1]!;
  voice.send({ type: 'audio', generationId, bytes: bytes(200) });
  await settle();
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
      expect(c.english.closed).toBe(0); // it listens on beside

      // And the call goes on: the next turn, from the second listener.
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

  /** Two short Tamil turns; `heard` says whether the English model made a turn of the first. */
  async function shortTurns(c: Call, heard: boolean) {
    c.listener.send({ type: 'speech_started', turnIndex: 1 });
    if (heard) {
      c.hear.start(1);
      c.scheduler.advance(300);
      c.hear.english(1, NONSENSE, 'partial');
    }
    c.scheduler.advance(700);
    if (heard) c.hear.english(1, NONSENSE);
    c.hear.listener(1, 'நாளைக்கு மழை பெய்யுமா', 'ta', 'turn_ended');
    c.scheduler.advance(1_500);
    await settle();
    if (heard) await c.finishAnswer(c.oldVoice);
    else c.scheduler.advance(8_000);
    c.hear.start(2);
    c.scheduler.advance(400);
    c.hear.english(2, 'male', 'partial');
    c.hear.listener(2, 'சென்னையில் மழை பெய்யுமா', 'ta', 'partial');
    c.scheduler.advance(400);
    c.hear.english(2, 'male');
    c.hear.listener(2, 'சென்னையில் மழை பெய்யுமா', 'ta', 'turn_ended');
    c.scheduler.advance(1_500);
    await settle();
  }

  it('two short Tamil turns: the one the English model never heard reaches the agent too', async () => {
    const c = await call();
    await c.greet();
    await shortTurns(c, false);
    expect(c.heard).toEqual([GREETING, 'நாளைக்கு மழை பெய்யுமா சென்னையில் மழை பெய்யுமா']);
    expect(c.newVoice.calls.join(' ')).toContain('First sentence of it.');
    expect(JSON.stringify(c.logger.events)).not.toMatch(/\p{Script=Tamil}/u);
  });

  it('two short Tamil turns: one the agent was already asked about is not sent again', async () => {
    const c = await call();
    await c.greet();
    await shortTurns(c, true);
    expect(c.heard).toEqual([GREETING, NONSENSE, 'சென்னையில் மழை பெய்யுமா']);
  });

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
    // The answer it could have read is dropped as well: one line says so.
    expect(spoken(c.oldVoice).join('')).toMatch(
      new RegExp(`First sentence of it. ?Second sentence of it.${LINES.en.answerOnScreen!}$`),
    );
    expect(spoken(c.oldVoice).filter((line) => line.includes('Second'))).toHaveLength(1);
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
    expect(c.english.samplesReceived - englishBefore).toBe(16_000);
    expect(c.listener.samplesReceived - before).toBe(16_000);
    await c.runtime.end('hangup');
    const usage = c.logger.events.find((e) => e.fields.event === 'call_usage')!.fields;
    const billed = (englishBefore + c.listener.samplesReceived - before) / 16_000;
    expect(usage.stt_audio_s).toBeCloseTo(billed, 1);
    expect(usage.detect_audio_s).toBeCloseTo((before + 16_000) / 16_000, 1);
  });
});

const TAMIL_ANSWER = 'நாளைக்கு மழை பெய்யும். குடை எடுத்துக்கொள்ளுங்கள்.';
const HAS_TAMIL = /\p{Script=Tamil}/u;
const ENGLISH = 'please check the weather for me';

describe('the Tamil voice fails (ADR-069)', () => {
  it('cannot open: one English line for each Tamil answer, and the call never ends', async () => {
    const c = await call({ steps: [[{ text: 'Hi.' }]], answer: TAMIL_ANSWER });
    await c.greet();
    refuse(c.newVoice);
    await tamil(c, 'listener');
    expect(spoken(c.oldVoice)).toEqual(['Hi.', LINES.en.answerOnScreen!]);
    for (const index of [2, 3, 4]) {
      await c.finishAnswer(c.oldVoice);
      await say(c, index, 'அப்புறம் ஞாயிற்றுக்கிழமை எப்படி இருக்கும்', 'ta');
    }
    expect(c.heard).toHaveLength(5);
    expect(spoken(c.oldVoice)).toEqual(['Hi.', ...Array<string>(4).fill(LINES.en.answerOnScreen!)]);
    expect(c.oldVoice.calls.join(' ')).not.toMatch(HAS_TAMIL);
    // The answers are on the screen.
    expect(JSON.stringify(c.transport.reliableStatuses)).toContain(TAMIL_ANSWER);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('refused before its first sound: the answer waiting for it is dropped, in English', async () => {
    const c = await call({ steps: [[{ text: 'Hi.' }]], answer: TAMIL_ANSWER });
    await c.greet();
    await tamil(c, 'listener');
    expect(spoken(c.newVoice).join('')).toMatch(HAS_TAMIL);
    c.newVoice.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    await settle();
    expect(spoken(c.oldVoice)).toEqual(['Hi.', LINES.en.answerOnScreen!]);
    expect(await lastMinute(c, c.oldVoice)).toContain(LINES.en.minuteLeft);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('built as calls build it, it has no English backup: every failure goes back', async () => {
    const failures: ((c: Call) => void)[] = [
      (c) => c.newVoice.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } }),
      (c) =>
        c.newVoice.send({
          type: 'generation_error',
          generationId: c.newVoice.calls.at(-1)!.split(' ')[1]!,
          error: { code: 'provider_error', recoverable: false, providerStatus: 404 },
        }),
    ];
    for (const fail of failures) {
      const c = await call({ steps: [[{ text: 'Hi.' }]], answer: TAMIL_ANSWER, routed: true });
      await c.greet();
      await tamil(c, 'listener');
      expect(spoken(c.newVoice).join('')).toMatch(HAS_TAMIL);
      fail(c);
      await settle();
      expect(c.backup.opens).toBe(0);
      expect(spoken(c.oldVoice)).toEqual(['Hi.', LINES.en.answerOnScreen!]);
      expect(c.logger.names()).toContain('lang_switch_rolled_back');
      expect(c.ended).toEqual([]);
      await c.runtime.end('hangup');
    }
  });

  it('refused in the middle of an answer: the rest is lost, and Twring says so', async () => {
    const c = await call({ steps: [[{ text: 'Hi.' }]], answer: TAMIL_ANSWER });
    await c.greet();
    await tamil(c, 'listener');
    await sound(c.newVoice);
    c.newVoice.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    await settle();
    expect(spoken(c.oldVoice)).toEqual(['Hi.', LINES.en.replyBroken]);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('fails while the agent is still answering: the line comes once it is done', async () => {
    let finish = (): void => undefined;
    const wait = new Promise<void>((resolve) => (finish = resolve));
    const c = await call({
      steps: [
        [{ text: 'Hi.' }],
        [{ text: 'நாளைக்கு மழை பெய்யும். ' }, { wait }, { text: 'Take an umbrella.' }],
      ],
    });
    await c.greet();
    refuse(c.newVoice);
    await tamil(c, 'listener');
    expect(spoken(c.oldVoice)).toEqual(['Hi.']);
    finish();
    await settle();
    expect(spoken(c.oldVoice)).toEqual(['Hi.', LINES.en.answerOnScreen!]);
    await c.runtime.end('hangup');
  });

  it('an approval asked in Tamil is asked again in English, on the phone only', async () => {
    const c = await call({ steps: [[{ text: 'Hi.' }], [{ approval: 'apr_1' }]] });
    await c.greet();
    refuse(c.newVoice);
    await tamil(c, 'listener');
    expect(spoken(c.oldVoice).slice(1)).toEqual([
      'Your agent wants to delete files. Please answer on your phone.',
    ]);
    await c.finishAnswer(c.oldVoice);
    await say(c, 2, 'yes');
    expect(c.decisions).toEqual([]);
    await c.runtime.end('hangup');
    expect(c.decisions).toEqual(['apr_1 deny']);
  });

  it('an old voice that is gone too ends nothing before its own tries are used up', async () => {
    const c = await call({ steps: [[{ text: 'Hi.' }]], answer: TAMIL_ANSWER });
    await c.greet();
    refuse(c.newVoice);
    c.oldVoice.failNextOpen = { code: 'connection_lost', recoverable: true };
    await tamil(c, 'listener');
    c.scheduler.advance(250);
    await settle();
    expect(c.oldVoice.opens).toBe(3);
    expect(spoken(c.oldVoice)).toEqual(['Hi.', LINES.en.answerOnScreen!]);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });
});

/** What the phone was told about the language. */
const shown = (c: Call) =>
  c.transport.reliableStatuses.flatMap((status) =>
    status.type === 'language' ? [`${status.language} ${status.switched}`] : [],
  );

describe('the phone shows the switch, and can take it back (ADR-069)', () => {
  it('a tap: English voice, lines and hearing, and no second switch by itself', async () => {
    const c = await call({ steps: [[{ text: 'Hi.' }], [{ text: 'Done.' }]] });
    await c.greet();
    expect(shown(c)).toEqual([]);
    await tamil(c, 'listener');
    expect(shown(c)).toEqual(['ta true']);
    await c.finishAnswer(c.newVoice);
    // A phone that was away may have missed it.
    c.transport.emit({ type: 'caller_left' });
    c.transport.emit({ type: 'caller_joined' });
    expect(shown(c)).toEqual(['ta true', 'ta true']);
    c.transport.reliableStatuses.length = 0;
    // A late tap for another language undoes nothing.
    c.transport.emit({ type: 'wrong_language', language: 'hi' });
    expect(shown(c)).toEqual([]);
    c.transport.emit({ type: 'wrong_language', language: 'ta' });
    await settle();
    expect(shown(c)).toEqual(['en false']);
    expect(reverted(c)[0]!.fields).toMatchObject({ reason_code: 'tapped', language: 'ta' });
    c.transport.emit({ type: 'wrong_language', language: 'ta' });
    expect(reverted(c)).toHaveLength(1);

    // The English session hears the call, and a new listener hears Tamil beside it.
    c.english.send({ type: 'speech_started', turnIndex: 2 });
    c.listener.send({ type: 'speech_started', turnIndex: 0 });
    c.scheduler.advance(1_000);
    c.hear.listener(0, TAMIL, 'ta', 'turn_ended');
    c.hear.english(2, NONSENSE);
    await settle();
    c.scheduler.advance(1_500);
    await settle();
    expect(shown(c)).toHaveLength(1);
    expect(c.heard.at(-1)).toBe(NONSENSE);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('a tap over a Tamil answer stops it; asking for Tamil still works after it', async () => {
    const c = await call({
      steps: [[{ text: 'Hi.' }], [{ text: TAMIL_ANSWER }], [{ text: TAMIL_ANSWER }]],
    });
    await c.greet();
    await tamil(c, 'listener');
    await sound(c.newVoice);
    c.transport.emit({ type: 'wrong_language', language: 'ta' });
    await settle();
    expect(c.newVoice.closed).toBe(1);
    expect(spoken(c.oldVoice)).toEqual(['Hi.', LINES.en.replyBroken]);
    await c.finishAnswer(c.oldVoice);
    c.english.send({ type: 'speech_started', turnIndex: 2 });
    c.english.send({
      ...{ type: 'turn_ended', turnIndex: 2, text: 'Switch to Tamil.' },
      confidence: { mean: 0.99, min: 0.9, lowWords: 0 },
    });
    await settle();
    expect(shown(c)).toEqual(['ta true', 'en false', 'ta true']);
    await c.runtime.end('hangup');
  });

  it('a tap while Twring says something: it is said again, in English', async () => {
    const c = await call({ steps: [[{ text: 'Hi.' }], [{ text: 'Done.' }]] });
    await c.greet();
    await tamil(c, 'listener');
    await c.finishAnswer(c.newVoice);
    // Until the line is being said, and no longer: a voice that stays silent is given up.
    for (let i = 0; i < 60 && spoken(c.newVoice).length < 2; i += 1) {
      c.scheduler.advance(1_000);
      await settle();
    }
    expect(spoken(c.newVoice)).toEqual(['Done.', LINES.ta.minuteLeft]);
    expect(spoken(c.oldVoice)).toEqual(['Hi.']);
    c.transport.emit({ type: 'wrong_language', language: 'ta' });
    await settle();
    expect(spoken(c.oldVoice)).toEqual(['Hi.', LINES.en.minuteLeft]);
    await c.runtime.end('hangup');
  });

  it('a tap with nothing switched, and a lost voice: the line is gone, nothing else', async () => {
    const c = await call();
    await c.greet();
    c.transport.emit({ type: 'wrong_language', language: 'ta' });
    expect(reverted(c)).toEqual([]);
    refuse(c.newVoice);
    await tamil(c, 'listener');
    expect(shown(c)).toEqual(['ta true', 'en false']);
    c.transport.emit({ type: 'wrong_language', language: 'ta' });
    await settle();
    expect(reverted(c)).toEqual([]);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });
});

describe('a call that begins in Tamil (ADR-069)', () => {
  const hear = async (c: Call, index: number) => {
    c.english.send({ type: 'speech_started', turnIndex: index });
    c.english.send({ type: 'turn_ended', turnIndex: index, text: TAMIL });
    await settle();
    c.scheduler.advance(1_500);
    await settle();
  };

  it('loses its voice: the English one never reads Tamil, and says what is on the screen', async () => {
    const c = await call({ inTamil: true, answer: TAMIL_ANSWER });
    await hear(c, 0);
    expect(spoken(c.newVoice).join('')).toMatch(HAS_TAMIL);
    c.newVoice.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    await settle();
    await c.finishAnswer(c.oldVoice);
    await hear(c, 1);
    expect(spoken(c.oldVoice)).toEqual([LINES.en.answerOnScreen!, LINES.en.answerOnScreen!]);
    expect(await lastMinute(c, c.oldVoice)).toContain(LINES.en.minuteLeft);
    expect(c.logger.names()).toContain('lang_voice_lost');
    expect(shown(c)).toEqual([]);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('never gets its voice: it begins in English', async () => {
    const c = await call({ inTamil: true, refused: true, answer: TAMIL_ANSWER });
    await hear(c, 0);
    expect(spoken(c.oldVoice)).toEqual([LINES.en.answerOnScreen!]);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('one silent answer is no reason to leave Tamil, two are', async () => {
    const c = await call({ inTamil: true, answer: TAMIL_ANSWER });
    const fail = async () => {
      for (let i = 0; i < 2; i += 1) {
        const last = c.newVoice.calls.filter((line) => line.startsWith('speak ')).at(-1)!;
        c.newVoice.send({
          ...{ type: 'generation_error', generationId: last.split(' ')[1]! },
          error: { code: 'provider_error', recoverable: true },
        });
        await settle();
      }
    };
    await hear(c, 0);
    await fail();
    expect(c.oldVoice.opens).toBe(0);
    await hear(c, 1);
    await fail();
    expect(c.oldVoice.opens).toBe(1);
    expect(c.oldVoice.calls.join(' ')).not.toMatch(HAS_TAMIL);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });
});

describe('undoing a wrong switch (ADR-069)', () => {
  it('two English turns: each reaches the agent once, and voice and lines are English', async () => {
    const c = await call();
    await c.greet();
    await tamil(c, 'listener');
    await c.finishAnswer(c.newVoice);
    await say(c, 2, ENGLISH);
    await c.finishAnswer(c.newVoice);
    const before = spoken(c.oldVoice).length;
    await say(c, 3, `${ENGLISH} now`);
    expect(c.heard).toEqual([GREETING, TAMIL, ENGLISH, `${ENGLISH} now`]);
    expect(spoken(c.oldVoice).slice(before).join('')).toContain('First sentence of it.');
    expect(c.newVoice.closed).toBe(1);
    expect(reverted(c)[0]!.fields).toMatchObject({ reason_code: 'english' });
    expect(await lastMinute(c, c.oldVoice)).toContain(LINES.en.minuteLeft);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('asked over a Tamil answer: it stops, nothing of it is said again, the agent is told', async () => {
    const c = await call({
      steps: [[{ text: 'Hi.' }], [{ text: TAMIL_ANSWER }], [{ text: 'Sure.' }]],
    });
    await c.greet();
    await tamil(c, 'listener');
    await sound(c.newVoice);
    await say(c, 2, 'Speak English.');
    expect(c.heard).toEqual([GREETING, TAMIL, 'Speak English.']);
    expect(spoken(c.oldVoice)).toEqual(['Hi.', 'Sure.']);
    expect(reverted(c)).toHaveLength(1);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('asked before a Tamil answer was heard: it is only on the screen', async () => {
    const c = await call({
      steps: [[{ text: 'Hi.' }], [{ text: TAMIL_ANSWER }], [{ text: 'Sure.' }]],
    });
    await c.greet();
    await tamil(c, 'listener');
    await say(c, 2, 'Speak English.');
    expect(c.heard).toEqual([GREETING, TAMIL, 'Speak English.']);
    expect(spoken(c.oldVoice)).toEqual(['Hi.', 'Sure.']);
    expect(JSON.stringify(c.transport.reliableStatuses)).toContain(TAMIL_ANSWER);
    await c.runtime.end('hangup');
  });

  it('asked before an English answer was heard: the old voice says it, once', async () => {
    const c = await call({
      steps: [[{ text: 'Hi.' }], [{ text: 'It rains.' }], [{ text: 'Ok.' }]],
    });
    await c.greet();
    await tamil(c, 'listener');
    await say(c, 2, 'Speak English.');
    expect(c.heard).toHaveLength(3);
    expect(spoken(c.oldVoice).join(' ').replace(/\s+/g, ' ')).toBe('Hi. It rains. Ok.');
    await c.runtime.end('hangup');
  });

  it('asked while an approval waits: nothing is approved, and the agent is told after it', async () => {
    const c = await call({
      steps: [[{ text: 'Hi.' }], [{ approval: 'apr_1' }], [{ text: 'Sure.' }]],
    });
    await c.greet();
    await tamil(c, 'listener');
    await c.finishAnswer(c.newVoice);
    await say(c, 2, 'Speak English.');
    expect(spoken(c.oldVoice).at(-1)).toBe(
      'Your agent wants to delete files. Please answer on your phone.',
    );
    await say(c, 3, 'yes');
    expect(c.decisions).toEqual([]);
    expect(c.runtime.decideApproval('apr_1', 'deny')).toBe('applied');
    await c.finishAnswer(c.oldVoice);
    expect(c.decisions).toEqual(['apr_1 deny']);
    expect(c.heard).toEqual([GREETING, TAMIL, 'Speak English.']);
    await c.runtime.end('hangup');
  });

  it('asked while the new voice is failing to open: undone once, never rolled back as well', async () => {
    const c = await call({
      steps: [[{ text: 'Hi.' }], [{ text: TAMIL_ANSWER }], [{ text: 'Ok.' }]],
    });
    await c.greet();
    refuse(c.newVoice);
    c.hear.start(1);
    c.hear.listener(1, TAMIL, 'ta', 'turn_ended');
    await settle();
    expect(c.newVoice.opens).toBe(1);
    await say(c, 2, 'Speak English.');
    expect(c.newVoice.opens).toBe(1);
    expect(reverted(c)).toHaveLength(1);
    expect(c.logger.names()).not.toContain('lang_switch_rolled_back');
    expect(spoken(c.oldVoice)).toEqual(['Hi.', 'Ok.']);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('asked after the voice had already gone back: only a turn', async () => {
    const c = await call();
    await c.greet();
    refuse(c.newVoice);
    await tamil(c, 'listener');
    await c.finishAnswer(c.oldVoice);
    const opens = c.oldVoice.opens;
    await say(c, 2, 'Speak English.');
    expect(c.heard.at(-1)).toBe('Speak English.');
    expect(reverted(c)).toEqual([]);
    expect(c.oldVoice.opens).toBe(opens);
    await c.runtime.end('hangup');
  });

  it('a drop of voice and hearing after it: both come back in English', async () => {
    const c = await call();
    await c.greet();
    await tamil(c, 'listener');
    await say(c, 2, 'Speak English.');
    await c.finishAnswer(c.oldVoice);
    const drop = { code: 'connection_lost', recoverable: true } as const;
    c.oldVoice.send({ type: 'error', error: drop });
    c.english.send({ type: 'error', error: drop });
    c.scheduler.advance(250);
    await settle();
    expect([c.newVoice.opens, c.oldVoice.opens, c.english.opens]).toEqual([1, 3, 2]);
    c.english.send({ type: 'speech_started', turnIndex: 0 });
    c.hear.english(0, 'and tomorrow in Madurai');
    c.scheduler.advance(1_500);
    await settle();
    expect(c.heard.at(-1)).toBe('and tomorrow in Madurai');
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('hung up in the same tick: nothing is undone, opened or sent', async () => {
    for (const hangUpFirst of [true, false]) {
      const c = await call();
      await c.greet();
      await tamil(c, 'listener');
      await c.finishAnswer(c.newVoice);
      c.listener.send({ type: 'speech_started', turnIndex: 2 });
      const ending = hangUpFirst ? c.runtime.end('hangup') : undefined;
      c.hear.listener(2, 'Speak English.', 'en', 'turn_ended');
      await (ending ?? c.runtime.end('hangup'));
      await settle();
      c.scheduler.advance(10_000);
      await settle();
      expect(reverted(c)).toHaveLength(hangUpFirst ? 0 : 1);
      expect(c.oldVoice.opens - c.oldVoice.closed).toBe(0);
      expect(c.newVoice.opens - c.newVoice.closed).toBe(0);
      expect(c.ended).toEqual(['hangup']);
    }
  });

  it('the agent’s own voice asking for English undoes nothing', async () => {
    const c = await call({
      steps: [[{ text: 'Hi.' }], [{ text: 'Speak English if you like. I follow both.' }]],
    });
    await c.greet();
    await tamil(c, 'listener');
    await sound(c.newVoice);
    await say(c, 2, 'speak English');
    expect(c.logger.names()).toContain('echo_rejected');
    expect(reverted(c)).toEqual([]);
    expect(c.heard).toHaveLength(2);
    await c.runtime.end('hangup');
  });

  it('an agent that goes on in Tamil after it: what the old voice can read, then one line', async () => {
    const c = await call({
      steps: [
        [{ text: 'Hi.' }],
        [{ text: 'Ok.' }],
        [{ text: 'Sure. ' }, { text: TAMIL_ANSWER }, { text: ' Bye.' }],
      ],
    });
    await c.greet();
    await tamil(c, 'listener');
    await c.finishAnswer(c.newVoice);
    await say(c, 2, 'Speak English.');
    await sound(c.oldVoice);
    const generationId = c.oldVoice.calls.at(-1)!.split(' ')[1]!;
    c.oldVoice.send({ type: 'done', generationId });
    c.scheduler.advance(1_000);
    await settle();
    expect(spoken(c.oldVoice).map((line) => line.trim())).toEqual([
      'Hi.',
      'Sure.',
      LINES.en.replyBroken,
    ]);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('no word of the caller or the agent is in the log', async () => {
    const c = await call({ answer: TAMIL_ANSWER });
    await c.greet();
    await tamil(c, 'listener');
    await say(c, 2, 'Speak English.');
    await c.runtime.end('hangup');
    expect(JSON.stringify(c.logger.events)).not.toMatch(/\p{Script=Tamil}|Speak English|greeting/u);
  });
});

describe('Tamil, English and Tamil again (ADR-069)', () => {
  const ASK = 'Can we switch back to Tamil?';
  /** In English after a Tamil part, with the English session's own turn as the last one. */
  async function returned(steps: Step[][]) {
    const c = await call({ steps: [[{ text: 'Hi.' }], [{ text: 'Ok.' }], ...steps] });
    await c.greet();
    await tamil(c, 'listener');
    await c.finishAnswer(c.newVoice);
    await say(c, 2, 'Speak English.');
    await c.finishAnswer(c.oldVoice);
    return c;
  }
  const ask = async (c: Call, text = ASK) => {
    c.english.send({ type: 'speech_started', turnIndex: 2 });
    c.english.send({
      ...{ type: 'turn_ended', turnIndex: 2, text },
      confidence: { mean: 0.99, min: 0.99, lowWords: 0 },
    });
    await settle();
    c.scheduler.advance(1_500);
    await settle();
  };

  it('asked for: the agent gets it once, and its Tamil answer is spoken', async () => {
    const c = await returned([[{ text: 'Sure.' }], [{ text: TAMIL_ANSWER }]]);
    await ask(c);
    expect(c.heard).toEqual([GREETING, TAMIL, 'Speak English.', ASK]);
    expect(spoken(c.newVoice).join('')).toContain('மழை பெய்யும்');
    expect(c.logger.names()).not.toContain('answer_unread');
    expect(await lastMinute(c, c.newVoice)).toContain(LINES.ta.minuteLeft);
    await c.runtime.end('hangup');
    expect(JSON.stringify(c.logger.events)).not.toMatch(/\p{Script=Tamil}|Tamil\?/u);
  });

  it('the voice fails at the second switch: one English line, and no third switch', async () => {
    const c = await returned([[{ text: 'Sure.' }], [{ text: TAMIL_ANSWER }]]);
    refuse(c.newVoice);
    await ask(c);
    expect(spoken(c.oldVoice).filter((line) => line === LINES.en.answerOnScreen)).toHaveLength(1);
    await c.finishAnswer(c.oldVoice);
    const opens = c.listener.opens;
    await say(c, 0, 'Speak English.');
    c.scheduler.advance(1_500);
    await settle();
    expect(c.logger.events.filter((e) => e.fields.event === 'lang_hearing_back')).toHaveLength(2);
    expect(c.listener.opens).toBe(opens);
    expect(c.ended).toEqual([]);
    await c.runtime.end('hangup');
  });

  it('asked while an approval waits: on the phone only, and the agent is told after it', async () => {
    const c = await returned([[{ approval: 'apr_1' }], [{ text: 'Sure.' }]]);
    await c.finishAnswer(c.oldVoice);
    await ask(c, 'Speak Tamil.');
    expect(c.heard).not.toContain('Speak Tamil.');
    await say(c, 0, 'yes');
    expect(c.decisions).toEqual([]);
    expect(c.runtime.decideApproval('apr_1', 'deny')).toBe('applied');
    await settle();
    await c.finishAnswer(c.newVoice);
    expect(c.heard.slice(3)).toEqual(['Speak Tamil.']);
    await c.runtime.end('hangup');
  });
});
