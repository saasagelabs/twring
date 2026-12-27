import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SAMPLES_PER_FRAME } from '../audio/pcm';
import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import {
  DETECTOR_OPEN_TIMEOUT_MS,
  DETECT_WINDOW_MS,
  LanguageDetectGate,
  MAX_DETECTING_CALLS,
  createDetectingStt,
} from './detecting-stt';
import { VoicePipeline } from './pipeline';
import { FakeSttProvider, FakeTtsProvider } from './testing';
import {
  VoiceProviderError,
  type SttEvent,
  type SttProvider,
  type SttSession,
  type VoiceError,
} from './types';

const CALL_ID = 'call_aaaaaaaaaaaaaaaaaaaa';
const DROP: VoiceError = { code: 'connection_lost', recoverable: true, reason: 'socket_close' };
const RATE_LIMITED: VoiceError = { ...DROP, reason: 'connect_failed', providerStatus: 429 };

/** A second listener the test opens, refuses or breaks by hand. */
class ManualDetector implements SttProvider {
  readonly name = 'detector';
  opens = 0;
  closed = 0;
  aborted = false;
  audio: number[] = [];
  keyterms: (readonly string[])[] = [];
  throwOnAudio = false;
  private emit: ((event: SttEvent) => void) | undefined;
  private settle: { resolve(s: SttSession): void; reject(e: unknown): void } | undefined;

  constructor(private readonly auto = true) {}

  open(onEvent: (event: SttEvent) => void, signal: AbortSignal): Promise<SttSession> {
    this.opens += 1;
    this.emit = onEvent;
    signal.addEventListener('abort', () => (this.aborted = true));
    const opened = new Promise<SttSession>((resolve, reject) => {
      this.settle = { resolve, reject };
    });
    if (this.auto) this.accept();
    return opened;
  }

  accept(): void {
    this.settle?.resolve({
      sendAudio: (samples) => {
        if (this.throwOnAudio) throw new Error('boom');
        this.audio.push(...samples);
      },
      updateKeyterms: (terms) => this.keyterms.push(terms),
      close: () => {
        this.closed += 1;
        return Promise.reject(new Error('already gone'));
      },
    });
  }

  refuse(error: unknown): void {
    this.settle?.reject(error);
  }

  send(event: SttEvent): void {
    this.emit?.(event);
  }
}

const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ');

function setup(
  options: { detector?: SttProvider; gate?: LanguageDetectGate; onMainKey?: () => boolean } = {},
) {
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const english = new FakeSttProvider('english');
  const detector = new ManualDetector();
  const gate = options.gate ?? new LanguageDetectGate(() => scheduler.now());
  const stt = createDetectingStt({
    english,
    detector: options.detector ?? detector,
    onMainKey: options.onMainKey ?? (() => true),
    gate,
    scheduler,
    logger,
  });
  const audible = { now: false };
  const usage = stt.attachCall!({ callId: CALL_ID, agentAudible: () => audible.now });
  const events: SttEvent[] = [];
  const controller = new AbortController();
  const open = async () => {
    const session = await stt.open((event) => events.push(event), controller.signal);
    await flushMicrotasks();
    return session;
  };
  const named = (event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);
  return {
    scheduler,
    logger,
    english,
    detector,
    gate,
    stt,
    audible,
    usage,
    events,
    controller,
    open,
    named,
  };
}

/** The second listener hears one turn; judged half a second later. */
function hears(
  t: { detector: ManualDetector; scheduler: ManualScheduler },
  turnIndex: number,
  language: string,
  count: number,
) {
  t.detector.send({ type: 'speech_started', turnIndex });
  t.detector.send({
    type: 'turn_ended',
    turnIndex,
    text: words(count),
    confidence: { mean: 0.954, min: 0.9, lowWords: 0 },
    languages: { codes: [language], words: count, byCode: { [language]: count } },
  });
  t.scheduler.advance(500);
}

const unhandled = vi.fn();
beforeEach(() => {
  unhandled.mockClear();
  process.on('unhandledRejection', unhandled);
});
afterEach(async () => {
  await flushMicrotasks();
  process.off('unhandledRejection', unhandled);
  expect(unhandled).not.toHaveBeenCalled();
});

describe('what the pipeline sees', () => {
  /** The same English calls, with and without the second listener, through a real pipeline. */
  async function run(detecting: boolean) {
    const scheduler = new ManualScheduler();
    const logger = recordingLogger();
    const english = new FakeSttProvider('english');
    const detector = new ManualDetector();
    const events: SttEvent[] = [];
    const seen: unknown[] = [];
    const hearing: SttProvider = detecting
      ? createDetectingStt({
          english,
          detector,
          onMainKey: () => true,
          gate: new LanguageDetectGate(() => scheduler.now()),
          scheduler,
          logger,
        })
      : english;
    hearing.attachCall?.({ callId: CALL_ID, agentAudible: () => false });
    const stt: SttProvider = {
      name: hearing.name,
      open: (onEvent, signal) =>
        hearing.open((event) => {
          events.push(event);
          onEvent(event);
        }, signal),
    };
    const pipeline = new VoicePipeline({
      callId: CALL_ID,
      stt,
      tts: new FakeTtsProvider(),
      scheduler,
      logger: { info: (f) => seen.push(f), warn: (f) => seen.push(f) },
      onUserSpeechStarted: () => seen.push('started'),
      onUserSpeechDiscarded: () => seen.push('discarded'),
      onUserPartial: (text) => seen.push(['partial', text]),
      onUserTurn: (text) => seen.push(['turn', text]),
      onCaption: (caption) => seen.push(caption),
      onSpeech: () => undefined,
      playFrames: () => undefined,
      stopPlayback: () => 0,
      onFatal: (error, which) => seen.push(['fatal', which, error.code]),
    });
    const frames = (count: number) => {
      for (let i = 0; i < count; i += 1)
        pipeline.pushCallerAudio(new Int16Array(SAMPLES_PER_FRAME));
    };
    const turn = (turnIndex: number, text: string) => {
      english.send({ type: 'speech_started', turnIndex });
      english.send({ type: 'partial', turnIndex, text: text.slice(0, 3) });
      hears({ detector, scheduler }, turnIndex, 'hi', 7);
      english.send({
        type: 'turn_ended',
        turnIndex,
        text,
        confidence: { mean: 0.5, min: 0.1, lowWords: 2 },
      });
    };
    await pipeline.start();
    await flushMicrotasks();
    frames(20);
    turn(0, 'first turn');
    english.send({ type: 'speech_started', turnIndex: 1 });
    detector.send({ type: 'error', error: DROP });
    english.send({ type: 'speech_discarded', turnIndex: 1 });
    pipeline.updateKeyterms(['Acme']);
    // The English session drops mid-turn and comes back; the first try fails.
    english.send({ type: 'speech_started', turnIndex: 2 });
    english.send({ type: 'error', error: DROP });
    english.failNextOpen = DROP;
    frames(10);
    scheduler.advance(250);
    await flushMicrotasks();
    scheduler.advance(1_000);
    await flushMicrotasks();
    turn(0, 'after the drop');
    // And then its key is refused.
    english.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    const usage = pipeline.usage();
    await pipeline.close();
    return {
      events,
      seen,
      usage,
      samples: english.samplesReceived,
      keyterms: english.keytermUpdates,
      opens: english.opens,
      closed: english.closed,
      timers: scheduler.pending,
      detectorOpens: detector.opens,
      logged: logger.names(),
    };
  }

  it('is the same, event for event, with and without the second listener', async () => {
    const { detectorOpens, logged, ...withDetector } = await run(true);
    const { detectorOpens: none, logged: nothing, ...alone } = await run(false);
    expect(withDetector).toEqual(alone);
    expect(alone.events.map((e) => e.type)).toEqual([
      'speech_started',
      'partial',
      'turn_ended',
      'speech_started',
      'speech_discarded',
      'speech_started',
      'error',
      'speech_started',
      'partial',
      'turn_ended',
      'error',
    ]);
    expect(alone.seen).toContainEqual(['fatal', 'stt', 'auth_failed']);
    expect([detectorOpens, none]).toEqual([1, 0]);
    expect(logged).toEqual(['lang_detect_started', 'lang_turn', 'lang_detect_off']);
    expect(nothing).toEqual([]);
  });

  it('hands over the very same event objects, and keeps the English name', async () => {
    const t = setup();
    await t.open();
    const event: SttEvent = { type: 'turn_ended', turnIndex: 0, text: 'hi' };
    t.english.send(event);
    expect(t.events[0]).toBe(event);
    expect(t.stt.name).toBe('english');
  });

  it('a failed English open is the pipeline’s to see, and opens no second listener', async () => {
    const t = setup();
    t.english.failNextOpen = DROP;
    await expect(t.open()).rejects.toMatchObject({ error: DROP });
    expect(t.detector.opens).toBe(0);
    await t.open();
    expect(t.detector.opens).toBe(1);
  });

  it('opens nothing for a provider no call was attached to', async () => {
    const t = setup();
    const stt = createDetectingStt({
      english: t.english,
      detector: t.detector,
      onMainKey: () => true,
      gate: t.gate,
      scheduler: t.scheduler,
      logger: t.logger,
    });
    await stt.open(() => undefined, t.controller.signal);
    expect([t.detector.opens, t.scheduler.pending, t.logger.events.length]).toEqual([0, 0, 0]);
  });
});

describe('listening along', () => {
  it('logs counts and codes, never words, and what it would have done', async () => {
    const t = setup();
    await t.open();
    t.english.send({ type: 'speech_started', turnIndex: 0 });
    t.english.send({
      type: 'turn_ended',
      turnIndex: 0,
      text: 'secret garbage',
      confidence: { mean: 0.512, min: 0.1, lowWords: 1 },
    });
    hears(t, 0, 'ta', 7);
    t.audible.now = true;
    hears(t, 1, 'en', 6);
    t.audible.now = false;
    hears(t, 2, 'ta', 7);
    expect(t.named('lang_detect_started')).toEqual([
      { event: 'lang_detect_started', call_id: CALL_ID, open_ms: 0 },
    ]);
    const turns = t.named('lang_turn');
    expect(turns).toHaveLength(3);
    expect(turns[0]).toEqual({
      event: 'lang_turn',
      call_id: CALL_ID,
      turn: 1,
      words: 7,
      langs: 'ta',
      lang_words: { ta: 7 },
      conf_mean: 0.95,
      english_words: 2,
      english_conf_mean: 0.51,
      english_pending: false,
      countable: true,
      foreign_strong: true,
      english_strong: false,
      agent_audible: false,
    });
    expect(turns[1]).toMatchObject({ agent_audible: true, countable: false });
    expect(t.named('lang_decision')).toEqual([
      {
        event: 'lang_decision',
        call_id: CALL_ID,
        type: 'takeover',
        language: 'ta',
        turns: 3,
        foreign_turns: 2,
        english_turns: 0,
        at_ms: 1_500,
        shadow: true,
      },
    ]);
    expect(JSON.stringify(t.logger.events)).not.toMatch(/secret|word word/);
    // The decision closes the second listener; nothing is left running or logged again.
    expect(t.detector.closed).toBe(1);
    expect(t.scheduler.pending).toBe(0);
    hears(t, 3, 'ta', 7);
    expect(t.named('lang_turn')).toHaveLength(3);
    expect(t.named('lang_detect_off')).toEqual([]);
  });

  it('a late open misses nothing: the last 3 s go first, in order', async () => {
    const detector = new ManualDetector(false);
    const t = setup({ detector });
    const session = await t.open();
    for (let i = 0; i < 175; i += 1) session.sendAudio(new Int16Array(320).fill(i)); // 3.5 s
    session.updateKeyterms!(['Acme']);
    expect(t.usage.detectAudioMs()).toBe(0);
    detector.accept();
    await flushMicrotasks();
    session.sendAudio(new Int16Array(320).fill(175));
    expect(detector.audio).toHaveLength(48_000 + 320);
    expect([detector.audio[0], detector.audio[47_999], detector.audio.at(-1)]).toEqual([
      25, 174, 175,
    ]);
    expect(detector.keyterms).toEqual([['Acme']]);
    expect(t.english.samplesReceived).toBe(176 * 320);
    expect(t.usage.detectAudioMs()).toBe(3_020);
  });

  it('stops after 120 s', async () => {
    const t = setup();
    const session = await t.open();
    session.sendAudio(new Int16Array(16_000));
    t.scheduler.advance(DETECT_WINDOW_MS - 1);
    expect(t.detector.closed).toBe(0);
    t.scheduler.advance(1);
    expect(t.detector.closed).toBe(1);
    expect(t.named('lang_decision')).toMatchObject([{ type: 'window_end', at_ms: 120_000 }]);
    session.sendAudio(new Int16Array(16_000));
    expect(t.usage.detectAudioMs()).toBe(1_000);
    expect(t.scheduler.pending).toBe(0);
  });

  it('stops after 8 turns that count; greetings do not use them up', async () => {
    const t = setup();
    await t.open();
    for (let i = 0; i < 10; i += 1) hears(t, i, 'hi', 2);
    // One language after the other never makes two in a row.
    for (let i = 10; i < 17; i += 1) hears(t, i, i % 2 ? 'hi' : 'ta', 7);
    expect(t.named('lang_decision')).toEqual([]);
    hears(t, 17, 'hi', 7);
    expect(t.named('lang_decision')).toMatchObject([{ type: 'window_end', turns: 18 }]);
    expect(t.detector.closed).toBe(1);
  });

  it('judges a turn still waiting when the call ends', async () => {
    const t = setup();
    const session = await t.open();
    t.detector.send({
      type: 'turn_ended',
      turnIndex: 0,
      text: words(7),
      languages: { codes: ['hi'], words: 7, byCode: { hi: 7 } },
    });
    await session.close();
    expect(t.logger.names()).toEqual(['lang_detect_started', 'lang_turn', 'lang_detect_off']);
    expect(t.named('lang_detect_off')).toMatchObject([{ reason_code: 'call_ended', turns: 1 }]);
    expect(t.english.closed).toBe(1);
  });
});

describe('when the second listener fails', () => {
  const refusals: [string, unknown, string][] = [
    ['a refused open', new VoiceProviderError(DROP), 'open_connection_lost'],
    ['a rate limit', new VoiceProviderError(RATE_LIMITED), 'open_429'],
    ['anything else thrown', new Error('secret text'), 'open_connection_lost'],
  ];
  it.each(refusals)('%s turns it off with one line', async (_name, error, reason) => {
    const detector = new ManualDetector(false);
    const t = setup({ detector });
    const session = await t.open();
    detector.refuse(error);
    await flushMicrotasks();
    session.sendAudio(new Int16Array(320));
    expect(t.logger.events.map((e) => e.fields)).toMatchObject([
      { event: 'lang_detect_off', reason_code: reason },
    ]);
    expect(t.events).toEqual([]);
    expect(t.english.samplesReceived).toBe(320);
    expect(t.scheduler.pending).toBe(0);
    expect(detector.opens).toBe(1);
    expect(JSON.stringify(t.logger.events)).not.toContain('secret');
  });

  it('a provider that throws at once is a failure like any other', async () => {
    const t = setup({
      detector: {
        name: 'broken',
        open: () => {
          throw new Error('boom');
        },
      },
    });
    await t.open();
    expect(t.named('lang_detect_off')).toMatchObject([{ reason_code: 'open_connection_lost' }]);
  });

  it('gives up on an open after 3 s, and closes it if it comes later', async () => {
    const detector = new ManualDetector(false);
    const t = setup({ detector });
    await t.open();
    t.scheduler.advance(DETECTOR_OPEN_TIMEOUT_MS);
    expect(t.named('lang_detect_off')).toMatchObject([{ reason_code: 'open_timeout' }]);
    expect(detector.aborted).toBe(true);
    detector.accept();
    await flushMicrotasks();
    expect(detector.closed).toBe(1);
    expect(t.logger.events).toHaveLength(1);
  });

  it('a drop mid-call ends it: no error for the pipeline, no second try', async () => {
    const t = setup();
    const session = await t.open();
    t.detector.send({ type: 'error', error: DROP });
    t.detector.send({ type: 'error', error: DROP });
    t.english.send({ type: 'speech_started', turnIndex: 0 });
    expect(t.events.map((e) => e.type)).toEqual(['speech_started']);
    expect(t.named('lang_detect_off')).toMatchObject([{ reason_code: 'session_drops' }]);
    t.english.send({ type: 'error', error: DROP });
    await session.close();
    await t.open();
    expect([t.english.opens, t.detector.opens]).toEqual([2, 1]);
    expect(t.named('lang_detect_off')).toHaveLength(1);
  });

  it('an exception while sending or judging ends only the detection', async () => {
    const t = setup();
    const session = await t.open();
    t.detector.throwOnAudio = true;
    expect(() => session.sendAudio(new Int16Array(320))).not.toThrow();
    expect(t.english.samplesReceived).toBe(320);
    expect(t.named('lang_detect_off')).toMatchObject([{ reason_code: 'exception' }]);

    const stt = createDetectingStt({
      english: t.english,
      detector: t.detector,
      onMainKey: () => true,
      gate: t.gate,
      scheduler: t.scheduler,
      logger: t.logger,
    });
    stt.attachCall!({
      callId: CALL_ID,
      agentAudible: () => {
        throw new Error('boom');
      },
    });
    await stt.open(() => undefined, t.controller.signal);
    await flushMicrotasks();
    expect(() => t.detector.send({ type: 'speech_started', turnIndex: 0 })).not.toThrow();
    expect(t.named('lang_detect_off')).toHaveLength(2);
  });

  it('the call ending while it opens closes it without counting a failure', async () => {
    const detector = new ManualDetector(false);
    const t = setup({ detector });
    const session = await t.open();
    const failed = vi.spyOn(t.gate, 'failed');
    await session.close();
    expect(detector.aborted).toBe(true);
    detector.accept();
    await flushMicrotasks();
    expect(detector.closed).toBe(1);
    expect(failed).not.toHaveBeenCalled();
    expect(t.named('lang_detect_off')).toMatchObject([{ reason_code: 'call_ended' }]);
  });
});

describe('the shared limits', () => {
  const places = (gate: LanguageDetectGate) => {
    const taken: (() => void)[] = [];
    for (;;) {
      const place = gate.enter();
      if ('refused' in place) break;
      taken.push(place.leave);
    }
    for (const leave of taken) leave();
    return taken.length;
  };

  it('six at once; the seventh call listens as it always did', async () => {
    const t = setup();
    for (let i = 0; i < MAX_DETECTING_CALLS; i += 1) t.gate.enter();
    await t.open();
    expect(t.detector.opens).toBe(0);
    expect(t.named('lang_detect_off')).toEqual([
      { event: 'lang_detect_off', call_id: CALL_ID, reason_code: 'cap' },
    ]);
    expect(t.usage.detectAudioMs()).toBeUndefined();
  });

  type Setup = ReturnType<typeof setup>;
  const endings: [string, (t: Setup, session: SttSession) => unknown][] = [
    ['the session closes', (_t, session) => session.close()],
    ['the call is aborted', (t) => t.controller.abort()],
    ['the English session errors', (t) => t.english.send({ type: 'error', error: DROP })],
    ['the second listener drops', (t) => t.detector.send({ type: 'error', error: DROP })],
    ['the window ends', (t) => t.scheduler.advance(DETECT_WINDOW_MS)],
    [
      'a decision is made',
      (t) => {
        hears(t, 0, 'hi', 7);
        hears(t, 1, 'hi', 7);
      },
    ],
    [
      'it throws',
      (t, session) => {
        t.detector.throwOnAudio = true;
        session.sendAudio(new Int16Array(320));
      },
    ],
  ];
  it.each(endings)('the place is given back, once, when %s', async (_name, end) => {
    const t = setup();
    const session = await t.open();
    expect(places(t.gate)).toBe(MAX_DETECTING_CALLS - 1);
    await end(t, session);
    expect(places(t.gate)).toBe(MAX_DETECTING_CALLS);
    await session.close();
    expect(places(t.gate)).toBe(MAX_DETECTING_CALLS);
    expect([t.detector.closed, t.scheduler.pending]).toEqual([1, 0]);
    const last = t.logger.names().filter((n) => n === 'lang_detect_off' || n === 'lang_decision');
    expect(last).toHaveLength(1);
  });

  it.each([402, 429])('one %s pauses it for everyone for 10 minutes', (status) => {
    let now = 0;
    const gate = new LanguageDetectGate(() => now);
    gate.failed(status);
    expect(gate.enter()).toEqual({ refused: 'breaker' });
    now = 10 * 60_000 - 1;
    expect(gate.enter()).toEqual({ refused: 'breaker' });
    now += 1;
    expect(places(gate)).toBe(MAX_DETECTING_CALLS);
  });

  it('three failures in 10 minutes pause it; three further apart do not', () => {
    let now = 0;
    const gate = new LanguageDetectGate(() => now);
    gate.failed();
    now = 9 * 60_000;
    gate.failed();
    now = 10 * 60_000;
    gate.failed();
    expect(places(gate)).toBe(MAX_DETECTING_CALLS);
    now = 11 * 60_000;
    gate.failed();
    expect(gate.enter()).toEqual({ refused: 'breaker' });
  });

  it('a call placed while paused, or off the main key, opens nothing and says why once', async () => {
    const paused = setup();
    paused.gate.failed(429);
    const session = await paused.open();
    await session.close();
    await paused.open();
    expect(paused.named('lang_detect_off')).toMatchObject([{ reason_code: 'breaker' }]);
    const backup = setup({ onMainKey: () => false });
    await backup.open();
    expect(backup.named('lang_detect_off')).toMatchObject([{ reason_code: 'link_down' }]);
    expect(paused.detector.opens + backup.detector.opens).toBe(0);
    expect(places(backup.gate)).toBe(MAX_DETECTING_CALLS);
  });
});
