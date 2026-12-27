import type { TwringAgentAdapter } from '@twring/agent-adapter';
import { SPEAKER_LANGUAGES, type AgentEvent, type UserTurn } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import {
  AGENT_TIMEOUTS,
  ConversationController,
  isCheckIn,
  isFloorControl,
  type SpeechOutput,
} from './controller';
import { echoWords } from './echo';
import { CHECK_IN_WORDS, LINES, type LineLanguage } from './lines';

/** One sent turn: the test feeds its events by hand. */
class Run {
  private readonly events: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  private seq = 0;

  constructor(
    readonly turn: UserTurn,
    readonly signal: AbortSignal,
  ) {
    signal.addEventListener('abort', () => this.wake?.());
  }

  async push(event: object): Promise<void> {
    this.seq += 1;
    this.events.push({
      event_id: `evt_${this.seq}`,
      turn_id: this.turn.turnId,
      seq: this.seq,
      ...event,
    } as AgentEvent);
    this.wake?.();
    await flushMicrotasks();
  }

  activity = () => this.push({ type: 'activity', label: 'Thinking' });
  tool = () => this.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'search' });
  text = (delta: string) => this.push({ type: 'text.delta', message_id: 'm', delta });
  done = () => this.push({ type: 'done', status: 'completed' });

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      const next = this.events.shift();
      if (next !== undefined) yield next;
      else if (this.signal.aborted) throw new Error('aborted');
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

function setup(options: { cues?: boolean; language?: LineLanguage; toolEvents?: boolean } = {}) {
  const runs: Run[] = [];
  const spoken: string[] = [];
  let tones = 0;
  let generation = 0;
  const adapter: TwringAgentAdapter = {
    name: 'scripted',
    capabilities: {
      streamingText: true,
      cancellation: true,
      resumableStream: false,
      activityEvents: true,
      toolEvents: options.toolEvents ?? true,
      approvals: false,
      conversationResume: false,
      serverInitiatedCalls: false,
    },
    connect: () => Promise.resolve(),
    sendTurn: (turn, signal) => {
      const run = new Run(turn, signal);
      runs.push(run);
      return run;
    },
    cancelTurn: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  const speech: SpeechOutput = {
    begin: () => `gen_${(generation += 1)}`,
    append: (_id, text) => void spoken.push(text),
    end: () => undefined,
    cancel: () => undefined,
    callerOnsetAt: () => undefined,
    playedMs: () => 0,
    totalAudioMs: () => undefined,
    playTone: () => void (tones += 1),
  };
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const conversation = new ConversationController({
    callId: 'call_aaaaaaaaaaaaaaaaaaaa',
    adapter,
    speech,
    scheduler,
    logger,
    send: () => undefined,
    agentName: 'Hermes',
    shortTurnHoldMs: 800,
    ...(options.cues === true && { presenceCues: true, acknowledge: true }),
    ...(options.language !== undefined && { language: options.language }),
  });
  /** The caller says `text`; a short one is held first, as on a real call. */
  const say = async (text: string) => {
    conversation.userSpeechStarted();
    conversation.userTurn(text);
    scheduler.advance(800);
    await flushMicrotasks();
  };
  const sent = () => runs.map((run) => run.turn.text);
  const said = () => spoken.join('');
  return { conversation, scheduler, logger, runs, sent, said, say, tones: () => tones };
}

describe('a check-in while the agent works (the calls of 2026-12-23 and 24)', () => {
  it('"hello", then "hello?" before any event: the agent is not restarted and its answer is heard', async () => {
    const { say, runs, sent, said, logger } = setup();
    await say('hello');
    await say('hello?');
    await say('Hello? Are you there?');
    expect(sent()).toEqual(['hello']);
    expect(runs[0]!.signal.aborted).toBe(false);
    await runs[0]!.text('Hi, how can I help?');
    await runs[0]!.done();
    expect(said()).toContain('Hi, how can I help?');
    expect(sent()).toEqual(['hello']);
    const kept = logger.events.filter((e) => e.fields.event === 'turn_kept');
    expect(kept.map((e) => e.fields)).toEqual([
      expect.objectContaining({ turn_id: 'turn_1', kind: 'check_in', words: 1 }),
      expect.objectContaining({ turn_id: 'turn_1', kind: 'check_in', words: 4 }),
    ]);
    expect(JSON.stringify(kept).toLowerCase()).not.toContain('hello');
  });

  it('after the agent reported an activity: still not restarted', async () => {
    const { say, runs, sent, said } = setup();
    await say('what is on my calendar');
    await runs[0]!.activity();
    await say('hello?');
    expect(runs[0]!.signal.aborted).toBe(false);
    await runs[0]!.text('Two meetings.');
    await runs[0]!.done();
    expect(said()).toContain('Two meetings.');
    expect(sent()).toHaveLength(1);
  });

  it('while a tool runs: not queued as a request of its own', async () => {
    const { say, runs, sent } = setup();
    await say('what is on my calendar');
    await runs[0]!.tool();
    await say('Hermes, are you there?');
    await runs[0]!.done();
    expect(sent()).toHaveLength(1);
  });

  it('the answer that arrived while the caller was checking in plays, and "hello?" is not sent', async () => {
    const { conversation, scheduler, say, runs, sent, said } = setup();
    await say('what is on my calendar');
    conversation.userSpeechStarted();
    await runs[0]!.text('Two meetings.');
    await runs[0]!.done();
    expect(said()).not.toContain('Two meetings.');
    conversation.userTurn('hello?');
    scheduler.advance(800);
    await flushMicrotasks();
    expect(said()).toContain('Two meetings.');
    expect(sent()).toHaveLength(1);
  });

  it('an "okay" before the answer is not a request; after the agent spoke it is an answer', async () => {
    const { conversation, say, runs, sent } = setup();
    await say('what is on my calendar');
    await say('okay');
    expect(sent()).toHaveLength(1);
    await runs[0]!.text('Shall I read them out?');
    conversation.speechState('gen_1', 'playing');
    await runs[0]!.done();
    conversation.speechState('gen_1', 'finished');
    await say('okay');
    expect(sent().at(-1)).toBe('okay');
    expect(sent()).toHaveLength(2);
  });

  it('with nothing in progress, "hello" is the greeting and goes to the agent', async () => {
    const { conversation, say, runs, sent } = setup();
    await say('hello');
    await runs[0]!.text('Hi.');
    conversation.speechState('gen_1', 'playing');
    await runs[0]!.done();
    conversation.speechState('gen_1', 'finished');
    await say('hello?');
    expect(sent()).toEqual(['hello', 'hello?']);
  });

  it('a held "hello" followed by the request goes as one request', async () => {
    const { conversation, scheduler, sent } = setup();
    conversation.userTurn('hello');
    scheduler.advance(300);
    conversation.userSpeechStarted();
    conversation.userTurn('what is the weather');
    await flushMicrotasks();
    expect(sent()).toEqual(['hello what is the weather']);
  });

  it('"stop" still stops the agent', async () => {
    const { say, runs } = setup();
    await say('delete the old files');
    await runs[0]!.activity();
    await say('stop');
    expect(runs[0]!.signal.aborted).toBe(true);
  });

  it('a check-in after an answer the caller cut goes to the agent: that answer is gone', async () => {
    const { conversation, say, runs, sent, scheduler } = setup();
    await say('tell me a story');
    await runs[0]!.text('Once upon a time there was a fox.');
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('are you there');
    conversation.userTurn('are you there');
    scheduler.advance(2_000);
    await flushMicrotasks();
    expect(sent()).toEqual(['tell me a story', 'are you there']);
  });
});

describe('the caller hears that the agent is still there', () => {
  it('says each of its own lines once, then only the tone', async () => {
    const { say, said, tones, conversation } = setup({ cues: true });
    await say('what is on my calendar');
    await say('hello?');
    expect(said()).toBe(LINES.en.ack[0]);
    conversation.speechState('gen_1', 'finished');
    await say('hello?');
    expect(said()).toBe(LINES.en.ack[0] + LINES.en.progress);
    conversation.speechState('gen_2', 'finished');
    const before = tones();
    await say('hello?');
    expect(said()).toBe(LINES.en.ack[0] + LINES.en.progress);
    expect(tones()).toBe(before + 1);
  });

  it('stays quiet for an "okay", and with the cues off', async () => {
    const on = setup({ cues: true });
    await on.say('what is on my calendar');
    await on.say('okay');
    expect(on.said()).toBe('');
    const off = setup();
    await off.say('what is on my calendar');
    await off.say('hello?');
    expect(off.said()).toBe('');
  });
});

describe('real words while the agent works are never lost', () => {
  it('after an activity they wait for the answer; the first request is not cancelled', async () => {
    const { conversation, say, runs, sent, said } = setup();
    await say('what is on my calendar');
    await runs[0]!.activity();
    await say('and what is the weather in Chennai');
    expect(runs[0]!.signal.aborted).toBe(false);
    expect(sent()).toHaveLength(1);
    await runs[0]!.text('Two meetings.');
    conversation.speechState('gen_1', 'playing');
    await runs[0]!.done();
    expect(said()).toContain('Two meetings.');
    expect(sent()).toEqual(['what is on my calendar', 'and what is the weather in Chennai']);
  });

  it('with an agent that reports no tools too', async () => {
    const { say, runs, sent } = setup({ toolEvents: false });
    await say('book a table for two');
    await say('and order some flowers');
    expect(runs[0]!.signal.aborted).toBe(false);
    await runs[0]!.done();
    expect(sent()).toEqual(['book a table for two', 'and order some flowers']);
  });

  it('before any event they still join the request (keep talking)', async () => {
    const { say, runs, sent } = setup();
    await say('book a table for two');
    await say('at seven tonight');
    expect(runs[0]!.signal.aborted).toBe(true);
    expect(sent()[1]).toContain('book a table for two at seven tonight');
  });

  it('talking over an answer that was heard still interrupts it', async () => {
    const { conversation, say, runs, sent } = setup();
    await say('tell me a story');
    await runs[0]!.activity();
    await runs[0]!.text('Once upon a time there was a fox.');
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('tell me the weather');
    conversation.userTurn('tell me the weather');
    await flushMicrotasks();
    expect(runs[0]!.signal.aborted).toBe(true);
    expect(sent()).toEqual(['tell me a story', 'tell me the weather']);
  });
});

describe('a check-in or a wait in the awkward moments', () => {
  const calendar = 'what is on my calendar';
  const weather = 'and what is the weather';

  it.each(['error', 'timeout', 'empty'] as const)(
    'words waiting behind an unheard turn go out once when it ends by %s',
    async (end) => {
      const { say, runs, sent, scheduler } = setup();
      await say(calendar);
      await runs[0]!.activity();
      await say(weather);
      await say('hello?');
      expect(sent()).toEqual([calendar]);
      if (end === 'error') await runs[0]!.push({ type: 'error', code: 'boom', retryable: false });
      else if (end === 'empty') await runs[0]!.done();
      else scheduler.advance(AGENT_TIMEOUTS.idleMs);
      await flushMicrotasks();
      expect(sent()).toEqual([calendar, weather]);
    },
  );

  it('waiting words still go out when the agent finished during the "hello?"', async () => {
    const { conversation, scheduler, say, runs, sent, said } = setup();
    await say(calendar);
    await runs[0]!.activity();
    await say(weather);
    conversation.userSpeechStarted();
    await runs[0]!.text('Two meetings.');
    await runs[0]!.done();
    conversation.userTurn('hello?');
    scheduler.advance(800);
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    await flushMicrotasks();
    // Sent while the answer plays, as ADR-026 does.
    expect(said()).toBe('Two meetings.');
    expect(sent()).toEqual([calendar, weather]);
  });

  it('"hello?" over the previous answer keeps the request sent behind it, and its answer plays', async () => {
    const { conversation, scheduler, say, runs, sent, said } = setup();
    await say(calendar);
    await runs[0]!.tool();
    await say(weather);
    await runs[0]!.text('You have two meetings today, at ten and at four.');
    await runs[0]!.done();
    conversation.speechState('gen_1', 'playing');
    expect(sent()).toHaveLength(2);
    conversation.userSpeechStarted();
    conversation.userPartial('hello');
    conversation.userTurn('hello?');
    scheduler.advance(2_000);
    await flushMicrotasks();
    expect(runs[1]!.signal.aborted).toBe(false);
    await runs[1]!.text('Sunny.');
    await runs[1]!.done();
    expect(said()).toContain('Sunny.');
    expect(sent()).toHaveLength(2);
  });

  it('"okay" over the previous answer may answer it, so it is not swallowed', async () => {
    const { conversation, scheduler, say, runs, sent } = setup();
    await say(calendar);
    await runs[0]!.tool();
    await say(weather);
    await runs[0]!.text('Two meetings. Shall I move the first one to tomorrow?');
    await runs[0]!.done();
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('yeah');
    conversation.userTurn('yeah');
    scheduler.advance(2_000);
    await flushMicrotasks();
    expect(sent().at(-1)).toContain('yeah');
  });

  it('"hello?" over "One moment." cuts that line only; the answer still plays', async () => {
    const { conversation, scheduler, say, runs, sent, said } = setup({ cues: true });
    await say(calendar);
    scheduler.advance(2_500);
    expect(said()).toBe(LINES.en.ack[0]);
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('hello');
    conversation.userTurn('hello?');
    scheduler.advance(2_000);
    await flushMicrotasks();
    expect(sent()).toEqual([calendar]);
    await runs[0]!.text('Two meetings.');
    await runs[0]!.done();
    expect(said()).toContain('Two meetings.');
  });

  it('a "hello" whose hold ran out while the caller spoke on joins their words', async () => {
    const { conversation, scheduler, say, runs, sent } = setup();
    await say(calendar);
    await runs[0]!.activity();
    conversation.userTurn('hello');
    scheduler.advance(300);
    conversation.userSpeechStarted();
    scheduler.advance(1_000);
    conversation.userTurn('is the weather good');
    await runs[0]!.done();
    expect(sent()).toEqual([calendar, 'hello is the weather good']);
  });

  it('a "hello" whose hold ran out over noise leaves the agent working', async () => {
    const { conversation, scheduler, say, runs, sent, said } = setup();
    await say(calendar);
    conversation.userTurn('hello');
    scheduler.advance(300);
    conversation.userSpeechStarted();
    scheduler.advance(1_000);
    await runs[0]!.text('Two meetings.');
    await runs[0]!.done();
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    expect(said()).toBe('Two meetings.');
    expect(sent()).toHaveLength(1);
  });

  it('the voice failing on the kept answer still ends the turn, and the call goes on', async () => {
    const { conversation, say, runs, sent } = setup();
    await say(calendar);
    await say('hello?');
    await runs[0]!.text('Two meetings.');
    await runs[0]!.done();
    conversation.speechState('gen_1', 'failed');
    await flushMicrotasks();
    await say('hello?');
    expect(sent()).toEqual([calendar, 'hello?']);
  });
});

describe('isCheckIn', () => {
  const check = (text: string, language?: LineLanguage, name?: string) =>
    isCheckIn(echoWords(text), language, name);

  it('takes only words that ask whether anyone is there', () => {
    for (const text of ['Hello?', 'hello, hello', 'Hey, are you still there?', 'Can you hear me?'])
      expect(check(text), text).toBe(true);
    for (const text of [
      '',
      'yes',
      'no',
      'hello world program',
      'are you there yet with it',
      'stop',
    ])
      expect(check(text), text).toBe(false);
  });

  it("allows the agent's name, but one word of a longer name alone is not a check-in", () => {
    expect(check('Hey Hermes', 'en', 'Hermes')).toBe(true);
    expect(check('Hermes?', 'en', 'Hermes')).toBe(true);
    expect(check('Hello Claude', 'en', 'Claude Code')).toBe(true);
    expect(check('build', 'en', 'Build Agent')).toBe(false);
    expect(check('Hermes?', 'en')).toBe(false);
  });

  it('knows every open language, and English in all of them', () => {
    for (const language of [...SPEAKER_LANGUAGES, 'id'] as const) {
      expect(check('hello?', language), language).toBe(true);
      const own = CHECK_IN_WORDS[language] ?? [];
      expect(own.length, language).toBeGreaterThan(0);
      for (const phrase of own) {
        expect(check(phrase, language), phrase).toBe(true);
        expect(isFloorControl(echoWords(phrase), language), phrase).toBe(false);
      }
    }
    expect(check('¿Hola? ¿Estás ahí?', 'es')).toBe(true);
    expect(check('हेलो, आप सुन रहे हैं?', 'hi')).toBe(true);
    expect(check('もしもし、聞こえますか？', 'ja')).toBe(true);
    expect(check('hola')).toBe(false);
  });
});

describe('Tamil, once a call switched to it (ADR-069)', () => {
  // The vowel signs of these words can be written as two characters: ஹ + ெ + ா for ஹொ.
  const apart = (text: string) => text.normalize('NFD');

  it('knows stop and check-in words as they are heard, punctuation and either spelling', () => {
    for (const spell of [(text: string) => text, apart]) {
      for (const text of ['ஹலோ, நான் பேசுறது கேக்குதா?', 'ஹலோ?', 'வணக்கம்!'])
        expect(isCheckIn(echoWords(spell(text)), 'ta'), text).toBe(true);
      for (const text of ['போதும்.', 'ஒரு நிமிடம்', 'நிறுத்துங்கள்!', 'பொறுங்கள்'])
        expect(isFloorControl(echoWords(spell(text)), 'ta'), text).toBe(true);
    }
    expect(isCheckIn(echoWords('எனக்கு நாளைக்கு மழை பெய்யுமா?'), 'ta')).toBe(false);
    expect(isFloorControl(echoWords('எனக்கு நாளைக்கு மழை பெய்யுமா?'), 'ta')).toBe(false);
  });

  it('keeps vowel signs, so different words stay different', () => {
    expect(echoWords('பொறு, கேக்குதா?')).toEqual(['பொறு', 'கேக்குதா']);
    expect(echoWords(apart('கோப்பு கொண்டு கௌரவம்'))).toEqual(['கோப்பு', 'கொண்டு', 'கௌரவம்']);
    expect(echoWords('கல்')).not.toEqual(echoWords('கால்'));
  });

  it('a call that switches takes Tamil words and speaks Tamil lines from then on', async () => {
    const t = setup();
    await t.say('please look for my order');
    await t.runs[0]!.activity();
    t.conversation.setLanguage('ta');
    await t.say('ஹலோ, நான் பேசுறது கேக்குதா?');
    expect(t.sent()).toEqual(['please look for my order']);
    expect(t.runs[0]!.signal.aborted).toBe(false);
    t.conversation.userTurn('stop'); // English is still understood
    expect(t.said()).toContain(LINES.ta.stopped);
  });
});
