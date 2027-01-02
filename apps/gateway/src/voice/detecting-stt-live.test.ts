import { describe, expect, it } from 'vitest';

import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import { LanguageDetectGate, MAX_DETECTING_CALLS, createDetectingStt } from './detecting-stt';
import { HOLD_MS } from './live-route';
import { BACK_WAIT_MS } from './switched-hearing';
import { FakeSttProvider } from './testing';
import type { SttEvent, VoiceError } from './types';

const TAMIL = 'எனக்கு நாளைக்கு சென்னையில் மழை பெய்யுமா சொல்லு';
const HALF = 'எனக்கு நாளைக்கு சென்னையில் மழை';
const DROP: VoiceError = { code: 'connection_lost', recoverable: true, reason: 'socket_close' };
const REFUSED: VoiceError = { code: 'auth_failed', recoverable: false };

const tagged = (text: string, language = 'ta') => {
  const words = text.split(' ').length;
  return { codes: [language], words, byCode: { [language]: words } };
};
const started = (turnIndex: number): SttEvent => ({ type: 'speech_started', turnIndex });
const partial = (turnIndex: number, text: string): SttEvent => ({
  type: 'partial',
  turnIndex,
  text,
});
const ended = (turnIndex: number, text: string): SttEvent => ({
  type: 'turn_ended',
  turnIndex,
  text,
});
const discarded = (turnIndex: number): SttEvent => ({ type: 'speech_discarded', turnIndex });

/** A second listener that also takes hints, as the real one does. */
class Listener extends FakeSttProvider {
  hints: (readonly string[])[] = [];
  /** What each session of it sends to. */
  sinks: ((event: SttEvent) => void)[] = [];
  override async open(onEvent: (event: SttEvent) => void) {
    const session = await super.open(onEvent);
    this.sinks.push(onEvent);
    return {
      ...session,
      updateLanguageHints: (hints: readonly string[]) => void this.hints.push(hints),
    };
  }
}

async function setup(
  options: {
    live?: boolean;
    onLanguage?: (() => void) | null;
    undo?: () => boolean;
    ownVoice?: (text: string) => boolean;
    gate?: LanguageDetectGate;
    /** Listens to the second listener too, and may throw. */
    beside?: (event: SttEvent | 'gone') => void;
  } = {},
) {
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const english = new FakeSttProvider('english');
  const listener = new Listener('listener');
  const hearing = new FakeSttProvider('tamil');
  const gate = options.gate ?? new LanguageDetectGate(() => scheduler.now());
  const order: string[] = [];
  const stt = createDetectingStt({
    english,
    detector: listener,
    onMainKey: () => true,
    gate,
    scheduler,
    logger,
    ...(options.live !== false && {
      hearingIn: (language) => {
        order.push(`hearing ${language}`);
        return hearing;
      },
    }),
  });
  const audible = { now: false };
  const usage = stt.attachCall!({
    callId: 'call_a',
    agentAudible: () => audible.now,
    ...(options.beside !== undefined && {
      besideHeard: options.beside,
      besideGone: () => options.beside?.('gone'),
    }),
    ownVoice: (text) => options.ownVoice?.(text) ?? audible.now,
    undoLanguage: () => {
      const undone = options.undo?.() ?? true;
      order.push(`undo ${undone}`);
      return undone;
    },
    ...(options.onLanguage !== null && {
      onLanguage: (language: string) => {
        options.onLanguage?.();
        order.push(`onLanguage ${language}`);
      },
    }),
  });
  const events: SttEvent[] = [];
  const controller = new AbortController();
  const open = async () => {
    const session = await stt.open((event) => {
      if (event.type === 'turn_ended') order.push('turn');
      events.push(event);
    }, controller.signal);
    await flushMicrotasks();
    return session;
  };
  const session = await open();
  /** The second listener hears a turn: its start, words so far, and its end. */
  const hears = {
    start: (index: number) => listener.send(started(index)),
    partial: (index: number, text: string, language?: string) =>
      listener.send({ type: 'partial', turnIndex: index, text, languages: tagged(text, language) }),
    end: (index: number, text: string, language?: string) =>
      listener.send({
        type: 'turn_ended',
        turnIndex: index,
        text,
        confidence: { mean: 0.95, min: 0.9, lowWords: 0 },
        languages: tagged(text, language),
      }),
  };
  const named = (event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);
  const short = () =>
    events.map((e) =>
      e.type === 'error' ? 'error' : `${e.type} ${e.turnIndex}${'text' in e ? ` ${e.text}` : ''}`,
    );
  return {
    ...{ scheduler, logger, english, listener, hearing, gate, stt, audible, usage, events },
    ...{ controller, open, session, hears, named, short, order },
  };
}

type Live = Awaited<ReturnType<typeof setup>>;
const PARTIAL_WORDS = 'yenaku nalaiku';

/** The English model is in a turn; the second listener ends the Tamil sentence first. */
function detectorFirst(t: Live) {
  t.english.send(started(0));
  t.hears.start(0);
  t.scheduler.advance(1_000);
  t.english.send(partial(0, PARTIAL_WORDS));
  t.hears.partial(0, HALF);
  t.scheduler.advance(1_000);
  t.hears.end(0, TAMIL);
}

/** The English model ends its turn first, while the second listener has the evidence. */
function englishFirst(t: Live) {
  t.english.send(started(0));
  t.hears.start(0);
  t.scheduler.advance(1_000);
  t.english.send(partial(0, PARTIAL_WORDS));
  t.hears.partial(0, HALF);
  t.english.send(ended(0, PARTIAL_WORDS));
}

/** Indexes in the order sent never go down, and no turn ends twice. */
function expectRising(events: SttEvent[]) {
  const indexes = events.flatMap((e) => (e.type === 'error' ? [] : [e.turnIndex]));
  expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
  const ends = events.flatMap((e) =>
    e.type === 'turn_ended' || e.type === 'speech_discarded' ? [e.turnIndex] : [],
  );
  expect(new Set(ends).size).toBe(ends.length);
}

describe('the sentence that switches a live call (ADR-069)', () => {
  it('second listener first: its words end the English turn, in the same tick', async () => {
    const t = await setup();
    detectorFirst(t);
    expect(t.short()).toEqual([
      'speech_started 0',
      `partial 0 ${PARTIAL_WORDS}`,
      `turn_ended 0 ${TAMIL}`,
    ]);
    // Everything moves before the agent is asked.
    expect(t.order).toEqual(['hearing ta', 'onLanguage ta', 'turn']);
    expect(t.listener.hints).toEqual([['en', 'ta']]);
    expect([t.english.closed, t.listener.closed]).toEqual([0, 0]); // both go on
    expect(t.stt.name).toBe('tamil');
    expect(t.named('lang_decision')).toEqual([
      expect.objectContaining({
        type: 'takeover',
        language: 'ta',
        shadow: false,
        first_turn: 'replaced',
        at_ms: 2_000,
      }),
    ]);
    expect(t.named('lang_turn')).toHaveLength(1);
    expect(t.scheduler.pending).toBe(0);
    expect(JSON.stringify(t.logger.events)).not.toMatch(/எனக்கு|yenaku/);
  });

  it('nothing the English session still says arrives, and later turns are numbered on', async () => {
    const t = await setup();
    detectorFirst(t);
    t.english.send(ended(0, 'late nonsense'));
    t.english.send({ type: 'error', error: REFUSED });
    t.hears.end(0, TAMIL); // the same turn again
    t.hears.start(1);
    t.hears.partial(1, 'சரி');
    t.hears.end(1, 'சரி நன்றி');
    expect(t.short().slice(3)).toEqual([
      'speech_started 1',
      'partial 1 சரி',
      'turn_ended 1 சரி நன்றி',
    ]);
    expectRising(t.events);
  });

  it('no English turn open: the sentence is a turn of its own, after the last one', async () => {
    const t = await setup();
    t.english.send(started(4));
    t.english.send(partial(4, 'hi'));
    t.english.send(ended(4, 'hi'));
    t.scheduler.advance(5_000);
    t.hears.start(0);
    t.scheduler.advance(2_000);
    t.hears.end(0, TAMIL);
    expect(t.short().slice(3)).toEqual(['speech_started 5', `turn_ended 5 ${TAMIL}`]);
    t.hears.start(1);
    t.hears.end(1, 'சரி');
    expect(t.short().slice(5)).toEqual(['speech_started 6', 'turn_ended 6 சரி']);
  });

  it('English first: its turn is held, and the sentence takes its place', async () => {
    const t = await setup();
    englishFirst(t);
    expect(t.short()).toHaveLength(2); // the end is not out
    t.scheduler.advance(400);
    t.hears.end(0, TAMIL);
    expect(t.short().slice(2)).toEqual([`turn_ended 0 ${TAMIL}`]);
    expect(t.named('lang_hold')).toEqual([
      expect.objectContaining({ held_ms: 400, ended: 'replaced' }),
    ]);
    expect(t.named('lang_decision')[0]).toMatchObject({ first_turn: 'held_replaced' });
    t.scheduler.advance(HOLD_MS);
    expect(t.short()).toHaveLength(3);
  });

  it('English gave up on the sound: the held discard becomes the sentence', async () => {
    const t = await setup();
    t.english.send(started(0));
    t.hears.start(0);
    t.hears.partial(0, HALF);
    t.english.send(discarded(0));
    t.hears.end(0, TAMIL);
    expect(t.short()).toEqual(['speech_started 0', `turn_ended 0 ${TAMIL}`]);
  });

  it('the agent was already asked in English: the call switches, nothing is sent again', async () => {
    const t = await setup();
    t.english.send(started(0));
    t.hears.start(0);
    t.scheduler.advance(300);
    t.english.send(partial(0, PARTIAL_WORDS));
    t.english.send(ended(0, PARTIAL_WORDS)); // before four Tamil words were heard
    t.scheduler.advance(1_500);
    t.hears.end(0, TAMIL);
    expect(t.short().slice(2)).toEqual([`turn_ended 0 ${PARTIAL_WORDS}`]);
    expect(t.named('lang_decision')[0]).toMatchObject({ first_turn: 'kept' });
    t.hears.start(1);
    t.hears.end(1, 'சரி');
    expect(t.short().slice(3)).toEqual(['speech_started 1', 'turn_ended 1 சரி']);
  });

  it('already asked, and a new English turn without words: that one is discarded', async () => {
    const t = await setup();
    t.english.send(started(0));
    t.hears.start(0);
    t.english.send(ended(0, 'yenaku'));
    t.english.send(started(1));
    t.hears.end(0, TAMIL);
    expect(t.short().slice(2)).toEqual(['speech_started 1', 'speech_discarded 1']);
    t.hears.start(1);
    t.hears.end(1, 'சரி');
    expect(t.short().slice(4)).toEqual(['speech_started 2', 'turn_ended 2 சரி']);
    expectRising(t.events);
  });

  it('a "Hello" the English model joined to the sentence is not lost', async () => {
    const t = await setup();
    t.english.send(started(0));
    t.hears.start(0);
    t.english.send(partial(0, 'Hello.'));
    t.hears.end(0, 'Hello.', 'en');
    t.scheduler.advance(300);
    t.hears.start(1);
    t.english.send(partial(0, 'Hello. yenaku'));
    t.scheduler.advance(1_500);
    t.hears.end(1, TAMIL);
    expect(t.short().at(-1)).toBe(`turn_ended 0 Hello. ${TAMIL}`);
  });

  it('a "Hello" sent as its own turn is not said twice', async () => {
    const t = await setup();
    t.english.send(started(0));
    t.hears.start(0);
    t.english.send(ended(0, 'Hello.'));
    t.hears.end(0, 'Hello.', 'en');
    t.scheduler.advance(2_000);
    t.english.send(started(1));
    t.hears.start(1);
    t.english.send(partial(1, 'yenaku'));
    t.scheduler.advance(1_500);
    t.hears.end(1, TAMIL);
    expect(t.short().slice(1)).toEqual([
      'turn_ended 0 Hello.',
      'speech_started 1',
      'partial 1 yenaku',
      `turn_ended 1 ${TAMIL}`,
    ]);
  });
});

describe('the English turn that waits', () => {
  const nonsense = ended(0, PARTIAL_WORDS);

  it.each<[string, (t: Live) => void, string]>([
    [
      'the sentence was not Tamil',
      (t) => t.hears.end(0, 'one two three four', 'en'),
      'not_live_language',
    ],
    [
      'it no longer sounds Tamil',
      (t) => t.hears.partial(0, `${HALF} and so on ok`, 'en'),
      'not_live_language',
    ],
    ['the second listener gave up', (t) => t.listener.send(discarded(0)), 'not_live_language'],
    ['the time is up', (t) => t.scheduler.advance(HOLD_MS), 'timeout'],
    [
      'the second listener broke',
      (t) => t.listener.send({ type: 'error', error: DROP }),
      'session_drops',
    ],
    ['the call ends', (t) => void t.session.close(), 'call_ended'],
    ['the call is aborted', (t) => t.controller.abort(), 'call_ended'],
  ])('goes out unchanged when %s', async (_name, happens, reason) => {
    const t = await setup();
    englishFirst(t);
    expect(t.events).toHaveLength(2);
    happens(t);
    expect(t.events.slice(2)).toEqual([nonsense]);
    expect(t.named('lang_hold')).toEqual([expect.objectContaining({ ended: reason })]);
    t.scheduler.advance(10_000);
    expect(t.events).toHaveLength(3);
    expect(t.named('lang_decision').filter((d) => d.type === 'takeover')).toEqual([]);
  });

  it('is at most 1500 ms late', async () => {
    const t = await setup();
    englishFirst(t);
    t.scheduler.advance(HOLD_MS - 1);
    expect(t.events).toHaveLength(2);
    t.scheduler.advance(1);
    expect(t.events).toHaveLength(3);
    expect(t.named('lang_hold')[0]).toMatchObject({ held_ms: 1_500 });
  });

  it('goes out before a new English turn, and before an English error', async () => {
    const t = await setup();
    englishFirst(t);
    t.english.send(started(1));
    expect(t.events.slice(2)).toEqual([nonsense, started(1)]);

    const broken = await setup();
    englishFirst(broken);
    broken.english.send({ type: 'error', error: DROP });
    expect(broken.events.slice(2)).toEqual([nonsense, { type: 'error', error: DROP }]);
  });

  it('never waits over the agent, for English, or for the second listener’s first words', async () => {
    const over = await setup();
    over.audible.now = true;
    englishFirst(over);
    expect(over.events).toHaveLength(3);

    const inEnglish = await setup();
    inEnglish.english.send(started(0));
    inEnglish.hears.start(0);
    inEnglish.hears.partial(0, 'please check the weather today', 'en');
    inEnglish.english.send(ended(0, 'please check the weather today'));
    expect(inEnglish.events).toHaveLength(2);
    expect(inEnglish.named('lang_hold')).toEqual([]);
  });

  it('an English call has the event stream of English alone', async () => {
    const say = (t: Live) => {
      for (let i = 0; i < 6; i += 1) {
        const text = `please check number ${i} for me now`;
        t.english.send(started(i));
        t.hears.start(i);
        t.english.send(partial(i, text));
        t.hears.partial(i, text, 'en');
        if (i % 2 === 0) t.hears.end(i, text, 'en');
        t.english.send(i === 3 ? discarded(i) : ended(i, text));
        if (i % 2 === 1) t.hears.end(i, text, 'en');
        t.scheduler.advance(700);
      }
    };
    const live = await setup();
    const shadow = await setup({ live: false });
    say(live);
    say(shadow);
    expect(live.events).toEqual(shadow.events);
    expect(live.named('lang_hold')).toEqual([]);
    expect(live.english.closed).toBe(0);
    // The shadow has decided; the live call goes on listening.
    expect(shadow.named('lang_decision')).toMatchObject([{ type: 'english' }]);
    expect(live.named('lang_decision')).toEqual([]);
  });
});

describe('what the call hears of the second listener (ADR-015 loudspeaker hold)', () => {
  const track = () => {
    const heard: string[] = [];
    const beside = (event: SttEvent | 'gone') =>
      void heard.push(event === 'gone' || event.type === 'error' ? 'gone' : event.type);
    return { heard, beside };
  };

  it('every event, until it is the call’s own hearing', async () => {
    const { heard, beside } = track();
    const t = await setup({ beside });
    t.hears.start(0);
    t.hears.partial(0, TAMIL);
    expect(heard).toEqual(['speech_started', 'partial']);
    t.hears.end(0, TAMIL); // switches the call
    expect(heard.slice(2)).toEqual(['turn_ended', 'gone']);
    t.hears.start(1);
    t.hears.end(1, TAMIL);
    expect(heard).toHaveLength(4);
    expect(t.short().at(-1)).toBe(`turn_ended 1 ${TAMIL}`);
  });

  it('its end once, however it ends', async () => {
    for (const end of ['error', 'close', 'abort'] as const) {
      const { heard, beside } = track();
      const t = await setup({ beside });
      if (end === 'error') t.listener.send({ type: 'error', error: DROP });
      else if (end === 'close') await t.session.close();
      else t.controller.abort();
      expect(heard).toEqual(['gone']);
    }
  });

  it('a call that throws at it loses neither the listening nor the switch', async () => {
    const t = await setup({
      beside: () => {
        throw new Error('boom');
      },
    });
    t.hears.start(0);
    t.hears.end(0, TAMIL);
    expect(t.order).toEqual(['hearing ta', 'onLanguage ta', 'turn']);
    expect(t.named('lang_detect_off')).toEqual([]);
  });

  it('nothing in shadow, which only listens (ADR-068)', async () => {
    const { heard, beside } = track();
    const t = await setup({ live: false, beside });
    t.hears.start(0);
    t.hears.end(0, TAMIL);
    await t.session.close();
    expect(t.named('lang_turn')).toHaveLength(1);
    expect(heard).toEqual([]);
  });
});

describe('when a switch cannot be', () => {
  it('no voice for it (no Cartesia key, a Grok voice): nothing listens along', async () => {
    const t = await setup({ onLanguage: null });
    expect(t.named('lang_detect_started')).toEqual([]);
    englishFirst(t);
    expect(t.events).toHaveLength(3);
    expect(t.english.closed).toBe(0);
  });

  it('it throws: the call goes on in English as if nothing happened', async () => {
    for (const heldFirst of [false, true]) {
      const t = await setup({
        onLanguage: () => {
          throw new Error('no voice');
        },
      });
      if (heldFirst) {
        englishFirst(t);
        t.hears.end(0, TAMIL);
      } else {
        detectorFirst(t);
        t.english.send(ended(0, PARTIAL_WORDS));
      }
      expect(t.short().at(-1)).toBe(`turn_ended 0 ${PARTIAL_WORDS}`);
      expect(t.events).toHaveLength(3);
      expect(t.english.closed).toBe(0);
      expect(t.listener.closed).toBe(1);
      expect(t.stt.name).toBe('english');
      expect(t.named('lang_switch_rolled_back')).toEqual([
        expect.objectContaining({ language: 'ta', reason_code: 'exception' }),
      ]);
      expect(t.named('lang_detect_off')[0]).toMatchObject({ reason_code: 'switch_failed' });
      t.session.sendAudio(new Int16Array(320));
      expect(t.english.samplesReceived).toBe(320);
    }
  });

  it('listens for the whole call: late Tamil after a long English talk still switches it', async () => {
    const t = await setup();
    for (let i = 0; i < 20; i += 1) {
      t.english.send(started(i));
      t.hears.start(i);
      t.scheduler.advance(20_000);
      t.english.send(partial(i, 'what is the weather in the city today'));
      t.english.send(ended(i, 'what is the weather in the city today'));
      t.hears.end(i, 'what is the weather in the city today', 'en');
      t.scheduler.advance(1_000);
    }
    expect(t.listener.closed).toBe(0);
    expect(t.named('lang_decision')).toEqual([]);
    t.hears.start(20);
    t.scheduler.advance(2_000);
    t.hears.end(20, TAMIL);
    expect(t.order).toContain('onLanguage ta');
    expect(t.named('lang_decision')).toMatchObject([{ type: 'takeover', shadow: false }]);
  });

  it('two Tamil turns below the live rule do not end the listening', async () => {
    const t = await setup();
    for (const index of [0, 1]) {
      t.hears.start(index);
      t.english.send(partial(index, PARTIAL_WORDS));
      t.english.send(ended(index, PARTIAL_WORDS));
      t.listener.send({
        type: 'turn_ended',
        turnIndex: index,
        text: `${TAMIL} சரி`,
        confidence: { mean: 0.82, min: 0.5, lowWords: 1 },
        languages: tagged(`${TAMIL} சரி`),
      });
      t.scheduler.advance(2_000);
    }
    expect(t.named('lang_decision')).toEqual([]);
    t.hears.start(2);
    t.hears.end(2, TAMIL);
    expect(t.named('lang_decision')[0]).toMatchObject({ type: 'takeover', shadow: false });
  });
});

describe('the call’s hearing after the switch', () => {
  it('gets all audio and words, with English beside it under the cap until the end', async () => {
    const scheduler = new ManualScheduler();
    const gate = new LanguageDetectGate(() => scheduler.now());
    const t = await setup({ gate });
    const others = Array.from({ length: MAX_DETECTING_CALLS - 1 }, () => gate.enter());
    expect(others.every((place) => 'leave' in place)).toBe(true);
    expect(gate.enter()).toEqual({ refused: 'cap' });
    t.session.sendAudio(new Int16Array(16_000));
    detectorFirst(t);
    expect(gate.enter()).toEqual({ refused: 'cap' }); // two sessions are open still

    t.session.sendAudio(new Int16Array(8_000));
    t.session.updateKeyterms?.(['Asha']);
    expect(t.english.samplesReceived).toBe(24_000);
    expect(t.listener.samplesReceived).toBe(24_000);
    expect(t.listener.keytermUpdates).toEqual([['Asha']]);
    expect(t.english.keytermUpdates).toEqual([['Asha']]);
    // The second listener's audio before the switch, and the English session's after it.
    expect(t.usage?.detectAudioMs()).toBe(1_500);
    await t.session.close();
    expect('leave' in gate.enter()).toBe(true);
    expect(t.listener.closed).toBe(1);
    expect(t.english.closed).toBe(1);
  });

  it('a drop reopens in Tamil, numbered on, and never listens along again', async () => {
    const t = await setup();
    detectorFirst(t);
    t.listener.send({ type: 'error', error: DROP });
    expect(t.events.at(-1)).toEqual({ type: 'error', error: DROP });
    await t.session.close();
    await t.open();
    expect(t.hearing.opens).toBe(1);
    expect([t.english.opens, t.english.closed]).toEqual([2, 1]); // beside it again
    expect(t.listener.opens).toBe(1);
    t.hearing.send(started(0));
    t.hearing.send(ended(0, 'சரி'));
    expect(t.short().slice(-2)).toEqual(['speech_started 1', 'turn_ended 1 சரி']);
    expectRising(t.events);
  });

  it('a tap while the Tamil hearing reopens: English hears the call, not the new one', async () => {
    const t = await setup();
    detectorFirst(t);
    t.listener.send({ type: 'error', error: DROP });
    await t.session.close();
    const opening = t.open();
    expect(t.usage?.takeBack?.('ta')).toBe(true);
    await opening;
    const before = t.events.length;
    t.hearing.send(started(0));
    t.hearing.send(ended(0, 'சரி'));
    t.english.send(started(0));
    t.english.send(ended(0, 'open the file'));
    expect(t.short().slice(before)).toEqual(['speech_started 1', 'turn_ended 1 open the file']);
    expect(t.hearing.closed).toBe(1);
    expectRising(t.events);
  });

  it('Tamil hearing refused, or gone twice: English hears the call rather than ending it', async () => {
    const refused = await setup();
    detectorFirst(refused);
    refused.hearing.failNextOpen = REFUSED;
    await refused.open();
    expect(refused.english.opens).toBe(2);
    refused.english.send(started(0));
    expect(refused.short().at(-1)).toBe('speech_started 1');
    expect(refused.named('lang_hearing_fallback')).toHaveLength(1);

    const flaky = await setup();
    detectorFirst(flaky);
    flaky.hearing.failNextOpen = DROP;
    await expect(flaky.open()).rejects.toMatchObject({ error: DROP });
    expect(flaky.english.opens).toBe(1);
    flaky.hearing.failNextOpen = DROP;
    await flaky.open();
    expect(flaky.english.opens).toBe(2);
  });
});

describe('undoing a wrong switch (ADR-069)', () => {
  const ENGLISH = 'please check the weather for me';
  const say = (t: Live, index: number, text: string, language = 'en') => {
    t.hears.start(index);
    t.hears.end(index, text, language);
  };

  it('two English turns: undone before the second goes out, and each goes out once', async () => {
    const t = await setup();
    detectorFirst(t);
    t.order.length = 0;
    say(t, 1, ENGLISH);
    t.scheduler.advance(2_000);
    say(t, 2, ENGLISH);
    expect(t.order).toEqual(['turn', 'undo true', 'turn']);
    expect(t.short().slice(3)).toEqual([
      'speech_started 1',
      `turn_ended 1 ${ENGLISH}`,
      'speech_started 2',
      `turn_ended 2 ${ENGLISH}`,
    ]);
    expect(t.named('lang_reverted')).toEqual([
      expect.objectContaining({
        language: 'ta',
        reason_code: 'english',
        turns: 2,
        english_turns: 2,
        confirmed: false,
        after_ms: 2_000,
      }),
    ]);
    expect(JSON.stringify(t.logger.events)).not.toMatch(/weather|எனக்கு/);
    // The English session hears the call again; its turn from before the switch never ended.
    expect(t.listener.closed).toBe(0);
    t.scheduler.advance(BACK_WAIT_MS);
    expect([t.english.opens, t.english.closed, t.listener.closed]).toEqual([1, 0, 1]);
  });

  it('after it the English session hears the call, numbered on, in Latin letters only', async () => {
    const t = await setup();
    detectorFirst(t);
    t.hears.start(1);
    t.hears.end(1, 'ஸ்பீக் இங்கிலீஷ்', 'ta');
    expect(t.named('lang_reverted')).toMatchObject([{ reason_code: 'asked' }]);
    expect(t.listener.hints.at(-1)).toEqual(['en']);
    // Said before the English session ended its turn: that one stays with the other, whole.
    t.hears.start(2);
    t.english.send(ended(0, 'speak english'));
    t.english.send(started(1));
    expect(t.listener.closed).toBe(0);
    t.hears.end(2, 'thank you');
    expect(t.listener.closed).toBe(0);
    t.english.send(ended(1, 'thank you'));
    expect(t.listener.closed).toBe(1);
    const before = t.english.samplesReceived;
    t.session.sendAudio(new Int16Array(320));
    expect(t.english.samplesReceived - before).toBe(320);
    t.hears.start(3);
    t.hears.end(3, TAMIL, 'ta');
    t.english.send(started(2));
    t.english.send(ended(2, 'what is the weather'));
    expect(t.short().slice(-4)).toEqual([
      'speech_started 2',
      'turn_ended 2 thank you',
      'speech_started 3',
      'turn_ended 3 what is the weather',
    ]);
    expectRising(t.events);
    expect(t.stt.name).toBe('english');
    expect(t.named('lang_hearing_back')).toHaveLength(1);
    // A drop after it is an English call's drop.
    t.english.send({ type: 'error', error: DROP });
    await t.session.close();
    expect(t.english.closed).toBe(1);
    await t.open();
    t.english.send(started(0));
    expect(t.short().at(-1)).toBe('speech_started 4');
  });

  it('the start of a word said while English opens is not lost', async () => {
    const t = await setup();
    detectorFirst(t);
    t.english.send({ type: 'error', error: REFUSED });
    say(t, 1, 'Speak English.');
    const before = t.english.samplesReceived;
    t.session.sendAudio(new Int16Array(640));
    await flushMicrotasks();
    expect(t.english.samplesReceived - before).toBe(640);
  });

  it('English cannot open: the many-language session goes on, told to expect English', async () => {
    const t = await setup();
    detectorFirst(t);
    t.english.send({ type: 'error', error: REFUSED });
    t.english.failNextOpen = REFUSED;
    say(t, 1, 'Speak English.');
    await flushMicrotasks();
    expect(t.named('lang_hearing_back_failed')).toHaveLength(1);
    expect(t.listener.closed).toBe(0);
    say(t, 2, 'hello there');
    expect(t.short().at(-1)).toBe('turn_ended 2 hello there');
  });

  it('a hiccup while English opens is tried once more, and it gets the call’s own words', async () => {
    const t = await setup();
    t.session.updateKeyterms!(['Twring']);
    detectorFirst(t);
    t.english.send({ type: 'error', error: REFUSED });
    t.english.failNextOpen = DROP;
    say(t, 1, 'Speak English.');
    await flushMicrotasks();
    await flushMicrotasks();
    expect(t.named('lang_hearing_back')).toHaveLength(1);
    expect(t.english.keytermUpdates.at(-1)).toEqual(['Twring']);
    expect(t.english.keytermUpdates).toHaveLength(2);
  });

  it('the voice had gone back before: hearing still goes back when asked', async () => {
    const t = await setup({ undo: () => false });
    detectorFirst(t);
    say(t, 1, 'Speak English.');
    t.scheduler.advance(BACK_WAIT_MS);
    expect(t.listener.closed).toBe(1);
    expect(t.named('lang_reverted')).toEqual([]);
    expect(t.named('lang_hearing_back')).toHaveLength(1);
  });

  it('the call ends while English opens: both are closed', async () => {
    const t = await setup();
    detectorFirst(t);
    t.english.send({ type: 'error', error: REFUSED });
    say(t, 1, 'Speak English.');
    const closed = t.english.closed;
    await t.session.close();
    await flushMicrotasks();
    expect(t.listener.closed).toBe(1);
    expect(t.english.closed).toBe(closed + 1);
    expect(t.named('lang_hearing_back')).toEqual([]);
  });

  it('undone on a session reopened after a drop: English hears the call from there', async () => {
    const t = await setup();
    detectorFirst(t);
    t.listener.send({ type: 'error', error: DROP });
    await t.session.close();
    await t.open();
    t.hearing.send(started(0));
    t.hearing.send(ended(0, 'ஸ்பீக் இன் இங்கிலீஷ்'));
    await flushMicrotasks();
    expect([t.hearing.closed, t.english.opens]).toEqual([1, 2]);
    t.english.send(started(0));
    expect(t.short().at(-1)).toBe('speech_started 2');
    expectRising(t.events);
  });

  it('asked for by voice, over a confirmed switch', async () => {
    const t = await setup();
    detectorFirst(t);
    say(t, 1, 'சரி நன்றி', 'ta');
    say(t, 2, 'Speak English.');
    expect(t.named('lang_reverted')).toEqual([
      expect.objectContaining({ reason_code: 'asked', confirmed: true }),
    ]);
    expect(t.short().at(-1)).toBe('turn_ended 2 Speak English.');
  });

  it('on the way back it is one undo, and no switch', async () => {
    const t = await setup();
    detectorFirst(t);
    say(t, 1, 'Speak English.');
    say(t, 2, TAMIL, 'ta');
    say(t, 3, 'Speak English.');
    expect(t.order.filter((step) => step.startsWith('onLanguage'))).toHaveLength(1);
    expect(t.order.filter((step) => step.startsWith('undo'))).toHaveLength(1);
    expect(t.short().slice(-3)).toEqual([
      `turn_ended 2 ${TAMIL}`,
      'speech_started 3',
      'turn_ended 3 Speak English.',
    ]);
  });

  it('asking for English before any switch is only a turn', async () => {
    const t = await setup();
    t.english.send(started(0));
    t.english.send(ended(0, 'Speak English.'));
    expect(t.order).toEqual(['turn']);
  });

  it('nothing left to undo, or an undo that throws: the turn goes out all the same', async () => {
    for (const undo of [
      () => false,
      () => {
        throw new Error('no');
      },
    ]) {
      const t = await setup({ undo });
      detectorFirst(t);
      say(t, 1, 'Speak English.');
      say(t, 2, 'Speak English.');
      expect(t.short().filter((line) => line.endsWith('English.'))).toHaveLength(2);
      expect(t.named('lang_reverted')).toEqual([]);
    }
  });

  it('hearing that drops after it reopens on the English chain, numbered on', async () => {
    const t = await setup();
    detectorFirst(t);
    say(t, 1, 'Speak English.');
    t.listener.send({ type: 'error', error: DROP });
    await t.session.close();
    await t.open();
    expect([t.english.opens, t.listener.opens, t.hearing.opens]).toEqual([2, 1, 0]);
    t.english.send(started(0));
    t.english.send(ended(0, 'hello'));
    expect(t.short().slice(-2)).toEqual(['speech_started 2', 'turn_ended 2 hello']);
    expectRising(t.events);
    // A failure of it is the call's to retry, as on any English call.
    t.english.failNextOpen = DROP;
    await expect(t.open()).rejects.toMatchObject({ error: DROP });
    expect(t.named('lang_hearing_fallback')).toEqual([]);
  });

  it('counts go on over a drop of the hearing before it', async () => {
    const t = await setup();
    detectorFirst(t);
    say(t, 1, ENGLISH);
    t.listener.send({ type: 'error', error: DROP });
    await t.open();
    t.hearing.send(started(0));
    t.hearing.send({
      type: 'turn_ended',
      turnIndex: 0,
      text: ENGLISH,
      languages: tagged(ENGLISH, 'en'),
    });
    expect(t.named('lang_reverted')).toHaveLength(1);
  });
});

/** The same English, as the many-language model wrote it and as the English one did. */
const LETTERS = 'ப்ளீஸ் செக் தி வெதர் ஃபார் மீ';
const CLEAR = 'please check the weather for me';
const LETTERS_2 = 'வாட் இஸ் தி டைம் நவ்';
const CLEAR_2 = 'what is the time now';
const SURE = 0.99;
const LOST = 0.5;

describe('English after the switch, in Tamil letters (ADR-069)', () => {
  /** The English model's words, each part with its confidence. */
  const says = (
    type: 'partial' | 'turn_ended',
    turnIndex: number,
    ...parts: [text: string, confidence: number][]
  ): SttEvent => ({
    type,
    turnIndex,
    text: parts.map(([text]) => text).join(' '),
    wordConfidences: parts.flatMap(([text, one]) => text.split(' ').map(() => one)),
  });
  const GARBAGE: [string, number] = [PARTIAL_WORDS, LOST];

  /** Switched, and one more Tamil turn: the English session's turn is open since the first. */
  async function switched(options?: Parameters<typeof setup>[0]) {
    const t = await setup(options);
    detectorFirst(t);
    t.scheduler.advance(3_000);
    t.hears.start(1);
    t.scheduler.advance(1_000);
    t.english.send(says('partial', 0, GARBAGE, ['male', LOST]));
    t.hears.end(1, TAMIL);
    t.scheduler.advance(3_000);
    return t;
  }
  const EARLIER: [string, number][] = [GARBAGE, ['male', LOST]];

  it('the owner’s call: both English turns in English letters, and back at the second', async () => {
    const t = await switched();
    t.hears.start(2);
    t.scheduler.advance(1_000);
    t.hears.partial(2, 'ப்ளீஸ் செக்');
    t.english.send(says('partial', 0, ...EARLIER, ['please check the', SURE]));
    t.hears.partial(2, 'ப்ளீஸ் செக் தி');
    t.english.send(says('partial', 0, ...EARLIER, [CLEAR, SURE]));
    t.hears.end(2, LETTERS);
    t.scheduler.advance(300);
    t.english.send(says('turn_ended', 0, ...EARLIER, [CLEAR, SURE]));
    expect(t.order).not.toContain('undo true');
    t.scheduler.advance(3_000);
    t.hears.start(3);
    t.english.send(started(1));
    t.scheduler.advance(1_000);
    t.english.send(says('partial', 1, [CLEAR_2, SURE]));
    t.order.length = 0;
    t.hears.end(3, LETTERS_2);
    expect(t.order).toEqual(['undo true', 'turn']);
    expect(t.listener.closed).toBe(0);
    t.scheduler.advance(300);
    t.english.send(says('turn_ended', 1, [CLEAR_2, SURE])); // its end of the same sentence
    expect([t.listener.closed, t.english.closed, t.english.opens]).toEqual([1, 0, 1]);
    t.english.send(started(2));
    t.english.send(says('turn_ended', 2, ['thank you', SURE]));
    expect(t.short().slice(5)).toEqual([
      'speech_started 2',
      'partial 2 ப்ளீஸ் செக்',
      'partial 2 please check the',
      `turn_ended 2 ${CLEAR}`,
      'speech_started 3',
      `turn_ended 3 ${CLEAR_2}`,
      'speech_started 4',
      'turn_ended 4 thank you',
    ]);
    expectRising(t.events);
    expect(t.events.find((e) => e.type === 'turn_ended' && e.turnIndex === 2)).toEqual({
      type: 'turn_ended',
      turnIndex: 2,
      text: CLEAR,
      confidence: { mean: expect.closeTo(SURE, 5) as number, min: SURE, lowWords: 0 },
    });
    expect(t.named('lang_turn_after')).toMatchObject([
      { heard_as_english: false, english_words: 1, english_conf_mean: 0.5 },
      { heard_as_english: true, english_words: 6, english_conf_mean: 0.99 },
      { heard_as_english: true, english_words: 5 },
    ]);
    expect(t.named('lang_reverted')).toMatchObject([
      { reason_code: 'english', heard_by: 'english', english_turns: 2 },
    ]);
    expect(t.named('lang_hearing_back')).toHaveLength(1);
    expect(JSON.stringify(t.logger.events)).not.toMatch(/\p{Script=Tamil}|weather|confidences/iu);
    await flushMicrotasks();
    expect(t.scheduler.pending).toBe(0);
  });

  it('a caption goes back when more words show that it is Tamil', async () => {
    const t = await switched();
    t.hears.start(2);
    t.english.send(says('partial', 0, ...EARLIER, ['on a call', SURE]));
    t.hears.partial(2, 'ஆன் அ கால்');
    t.hears.partial(2, TAMIL);
    expect(t.short().slice(-2)).toEqual(['partial 2 on a call', `partial 2 ${TAMIL}`]);
  });

  it.each<[string, string, [string, number][]]>([
    ['a Tamil sentence', TAMIL, [['when a call at chennai mail', 0.84]]],
    ['a Tamil sentence it did not hear', TAMIL, []],
    [
      'a sentence of both',
      'நாளைக்கு மீட்டிங் டைம் சேஞ்ச் பண்ணி டீம் எல்லாருக்கும் மெசேஜ் அனுப்பு',
      [
        ['meeting time change', SURE],
        ['money', 0.89],
        ['team message now', 0.95],
      ],
    ],
    ['two words', 'தேங்க் யூ', [['thank you', SURE]]],
  ])('never replaces %s', async (_name, text, english) => {
    const t = await switched();
    for (const index of [2, 3, 4]) {
      t.hears.start(index);
      t.english.send(started(index));
      t.scheduler.advance(1_000);
      if (english.length > 0) t.english.send(says('partial', index, ...english));
      t.hears.partial(index, text);
      t.hears.end(index, text);
      t.scheduler.advance(2_000);
      expect(t.short().slice(-2)).toEqual([
        `partial ${index} ${text}`,
        `turn_ended ${index} ${text}`,
      ]);
    }
    expect(t.named('lang_reverted')).toEqual([]);
  });

  it('asking for English is heard in its words too, whatever the other wrote', async () => {
    const t = await switched();
    t.hears.start(2);
    t.english.send(says('partial', 0, ...EARLIER, ['speak english', 0.85]));
    t.hears.end(2, 'ஸ்பீ கிங்லி ஷூ வேற');
    expect(t.short().at(-1)).toBe('turn_ended 2 speak english');
    expect(t.named('lang_reverted')).toMatchObject([{ reason_code: 'asked', heard_by: 'english' }]);
  });

  /** Turn 2 is over in Tamil letters, one word before the English session has it all. */
  async function lastWordMissing() {
    const t = await switched();
    t.hears.start(2);
    t.english.send(says('partial', 0, ...EARLIER, ['what is the time', SURE]));
    t.hears.end(2, 'வாட் இஸ் தி டைம் நவ்');
    expect(t.short().at(-1)).toBe('speech_started 2');
    return t;
  }

  it('waits a moment for the last word', async () => {
    const t = await lastWordMissing();
    t.hears.end(2, 'வாட் இஸ் தி டைம் நவ்'); // a repeat
    t.scheduler.advance(200);
    t.english.send(says('partial', 0, ...EARLIER, ['what is the time now', SURE]));
    expect(t.short().slice(-2)).toEqual(['speech_started 2', 'turn_ended 2 what is the time now']);
    t.scheduler.advance(1_000);
    expect(t.short().at(-1)).toBe('turn_ended 2 what is the time now');
    expect(t.scheduler.pending).toBe(0);
  });

  it.each<[string, (t: Live) => void, string[]]>([
    ['no more words', (t) => t.scheduler.advance(300), ['turn_ended 2 what is the time']],
    [
      'the next turn',
      (t) => t.hears.start(3),
      ['turn_ended 2 what is the time', 'speech_started 3'],
    ],
    [
      'the English session breaks',
      (t) =>
        t.english.send({ type: 'error', error: { code: 'connection_lost', recoverable: true } }),
      ['turn_ended 2 வாட் இஸ் தி டைம் நவ்'],
    ],
    ['the call is over', (t) => void t.session.close(), []],
  ])('and no longer: %s', async (_name, happens, expected) => {
    const t = await lastWordMissing();
    const before = t.short().length;
    happens(t);
    expect(t.short().slice(before)).toEqual(expected);
    t.scheduler.advance(1_000);
    expect(t.short().slice(before)).toEqual(expected);
    expect(t.scheduler.pending).toBe(0);
  });

  it('keeps English the many-language session wrote itself, and counts it', async () => {
    const t = await switched();
    for (const index of [2, 3]) {
      t.hears.start(index);
      t.english.send(started(index));
      t.english.send(says('partial', index, ['is my next meeting today', SURE]));
      t.hears.end(index, 'What is my next meeting today?');
      expect(t.short().at(-1)).toBe(`turn_ended ${index} What is my next meeting today?`);
      t.scheduler.advance(2_000);
    }
    expect(t.named('lang_reverted')).toMatchObject([{ reason_code: 'english' }]);
  });

  it('never the agent’s own voice', async () => {
    const t = await switched({ ownVoice: (text) => text === CLEAR || text === 'speak english' });
    for (const [index, text] of [
      [2, CLEAR],
      [3, CLEAR],
      [4, 'speak english'],
    ] as const) {
      t.hears.start(index);
      t.english.send(started(index));
      t.english.send(says('partial', index, [text, SURE]));
      t.hears.end(index, LETTERS);
      expect(t.short().at(-1)).toBe(`turn_ended ${index} ${LETTERS}`);
      t.scheduler.advance(2_000);
    }
    expect(t.named('lang_reverted')).toEqual([]);
  });

  /** Undone at turn 2, with the English session's turn 0 still open over it. */
  async function undone(options?: Parameters<typeof setup>[0]) {
    const t = await switched(options);
    t.hears.start(2);
    t.english.send(says('partial', 0, ...EARLIER, ['speak english', SURE]));
    t.hears.end(2, 'ஸ்பீக் இங்கிலீஷ்');
    expect(t.listener.closed).toBe(0);
    return t;
  }
  const SAID: [string, number][] = [...EARLIER, ['speak english', SURE]];

  it('an English turn that never ends: taken over after a moment, only new words go out', async () => {
    const t = await undone();
    t.scheduler.advance(BACK_WAIT_MS - 1);
    expect(t.listener.closed).toBe(0);
    t.scheduler.advance(1);
    expect(t.listener.closed).toBe(1);
    const sent = t.events.length;
    t.english.send(says('partial', 0, ...SAID));
    expect(t.events).toHaveLength(sent);
    t.english.send(says('partial', 0, ...SAID, ['what is', SURE]));
    t.english.send(says('turn_ended', 0, ...SAID, [CLEAR_2, SURE]));
    t.english.send(says('turn_ended', 0, ...SAID, [CLEAR_2, SURE]));
    t.english.send(started(1));
    expect(t.short().slice(sent)).toEqual([
      'speech_started 3',
      'partial 3 what is',
      `turn_ended 3 ${CLEAR_2}`,
      'speech_started 4',
    ]);
    expectRising(t.events);
  });

  it('or ends with nothing new: nothing of it goes out', async () => {
    for (const end of [says('turn_ended', 0, ...SAID), discarded(0)]) {
      const t = await undone();
      t.scheduler.advance(BACK_WAIT_MS);
      const sent = t.events.length;
      t.english.send(end);
      t.english.send(started(1));
      t.english.send(says('turn_ended', 1, ['hello', SURE]));
      const [start, turn] = t.short().slice(sent);
      expect([start!.split(' ')[0], turn!.split(' ')[0]]).toEqual(['speech_started', 'turn_ended']);
      expect(t.events).toHaveLength(sent + 2);
      expectRising(t.events);
    }
  });

  it('a repeat of an ended turn, or a late word of it, goes out no more', async () => {
    const t = await undone();
    t.english.send(says('turn_ended', 0, ...SAID));
    t.english.send(started(1));
    t.english.send(says('turn_ended', 1, ['hello', SURE]));
    const sent = t.events.length;
    t.english.send(says('turn_ended', 1, ['hello', SURE]));
    t.english.send(says('partial', 1, ['hello there', SURE]));
    expect(t.events).toHaveLength(sent);
    t.english.send(started(2));
    expect(t.events).toHaveLength(sent + 1);
  });

  it('a held turn that ends the call: nothing after it, and no place or timer is kept', async () => {
    const nexts: ((t: Live) => void)[] = [
      (t) => t.hears.end(3, TAMIL),
      (t) => t.english.send({ type: 'error', error: DROP }),
    ];
    for (const next of nexts) {
      let hangUp = (): void => undefined;
      const t = await switched({
        ownVoice: () => {
          hangUp();
          return false;
        },
      });
      t.hears.start(2);
      t.english.send(says('partial', 0, ...EARLIER, ['please check the weather', SURE]));
      t.hears.end(2, LETTERS); // it waits for the last words
      hangUp = () => void t.session.close();
      const sent = t.events.length;
      next(t);
      expect(t.events).toHaveLength(sent + 1);
      expect(t.scheduler.pending).toBe(0);
      const places = Array.from({ length: MAX_DETECTING_CALLS }, () => t.gate.enter());
      expect(places.every((place) => 'leave' in place)).toBe(true);
      expect([t.english.opens, t.listener.closed]).toEqual([1, 1]);
    }
  });

  it('a new sentence while it waits stays with the many-language session, whole', async () => {
    const t = await undone();
    t.scheduler.advance(1_000);
    t.hears.start(3);
    t.scheduler.advance(5_000);
    expect(t.listener.closed).toBe(0);
    t.english.send(says('partial', 0, ...SAID, [CLEAR, SURE]));
    t.hears.end(3, LETTERS);
    expect(t.short().at(-1)).toBe(`turn_ended 3 ${CLEAR}`);
    t.scheduler.advance(200);
    t.english.send(says('turn_ended', 0, ...SAID, [CLEAR, SURE]));
    expect(t.listener.closed).toBe(1);
    expect(t.short().at(-1)).toBe(`turn_ended 3 ${CLEAR}`);
    await flushMicrotasks();
    expect(t.scheduler.pending).toBe(0);
  });

  it('nothing to undo, or an undo that throws: hearing goes back, the turn is in English', async () => {
    for (const undo of [
      () => false,
      () => {
        throw new Error('no');
      },
    ]) {
      const t = await undone({ undo });
      expect(t.short().at(-1)).toBe('turn_ended 2 speak english');
      t.english.send(says('turn_ended', 0, ...SAID));
      expect(t.listener.closed).toBe(1);
      expect(t.scheduler.pending).toBe(0);
    }
  });

  it('the English session breaks beside: opened once more, then the call goes on without', async () => {
    const t = await switched();
    t.english.send({ type: 'error', error: DROP });
    await flushMicrotasks();
    expect([t.english.opens, t.english.closed]).toEqual([2, 1]);
    t.hears.start(2);
    t.english.send(started(0));
    t.english.send(says('partial', 0, [CLEAR, SURE]));
    t.hears.end(2, LETTERS);
    expect(t.short().at(-1)).toBe(`turn_ended 2 ${CLEAR}`);
    t.english.send({ type: 'error', error: DROP });
    await flushMicrotasks();
    expect([t.english.opens, t.english.closed]).toEqual([2, 2]);
    t.hears.start(3);
    t.hears.end(3, LETTERS);
    expect(t.short().at(-1)).toBe(`turn_ended 3 ${LETTERS}`);
    expect(t.events.some((e) => e.type === 'error')).toBe(false);
    expect(t.named('lang_beside_lost')).toEqual([
      expect.objectContaining({ reason_code: 'session_drops' }),
    ]);
    const free = Array.from({ length: MAX_DETECTING_CALLS }, () => t.gate.enter());
    expect(free.every((place) => 'leave' in place)).toBe(true);
  });

  it('breaks on the way back: opened once more, and it takes over', async () => {
    const t = await undone();
    t.english.send({ type: 'error', error: DROP });
    await flushMicrotasks();
    expect([t.english.opens, t.english.closed, t.listener.closed]).toEqual([2, 1, 1]);
    t.english.send(started(0));
    expect(t.short().at(-1)).toBe('speech_started 3');
    expect(t.scheduler.pending).toBe(0);
    // After it, an error is the call's.
    t.english.send({ type: 'error', error: DROP });
    expect(t.short().at(-1)).toBe('error');
  });

  it('gone for good on the way back: the many-language session goes on', async () => {
    const t = await undone();
    t.english.send({ type: 'error', error: REFUSED });
    await flushMicrotasks();
    expect(t.named('lang_hearing_back_failed')).toHaveLength(1);
    expect([t.english.opens, t.listener.closed, t.scheduler.pending]).toEqual([1, 0, 0]);
    expect(t.listener.hints.at(-1)).toEqual(['en']);
    t.hears.start(3);
    t.hears.end(3, CLEAR, 'en');
    expect(t.short().at(-1)).toBe(`turn_ended 3 ${CLEAR}`);
  });

  it.each<[string, () => Promise<Live>]>([
    ['beside', () => switched()],
    [
      'in the middle of a turn',
      async () => {
        const t = await switched();
        t.hears.start(2);
        return t;
      },
    ],
    ['on the way back', () => undone()],
    [
      'after it',
      async () => {
        const t = await undone();
        t.scheduler.advance(BACK_WAIT_MS);
        return t;
      },
    ],
    [
      'as the next listener is open',
      async () => {
        const t = await undone();
        t.scheduler.advance(BACK_WAIT_MS);
        await flushMicrotasks();
        return t;
      },
    ],
    [
      'after the second switch',
      async () => {
        const t = await undone();
        t.english.send(says('turn_ended', 0, ...SAID));
        await flushMicrotasks();
        t.hears.start(0);
        t.hears.end(0, TAMIL);
        expect(t.order.filter((step) => step === 'onLanguage ta')).toHaveLength(2);
        return t;
      },
    ],
    [
      'while English opens again',
      async () => {
        const t = await undone();
        t.english.send({ type: 'error', error: DROP });
        return t;
      },
    ],
  ])('the call ends %s: every session closed, no timer and no place left', async (_name, reach) => {
    for (const end of [(t: Live) => t.controller.abort(), (t: Live) => void t.session.close()]) {
      const t = await reach();
      end(t);
      await flushMicrotasks();
      expect(t.english.closed).toBe(t.english.opens);
      expect(t.listener.closed).toBe(t.listener.opens);
      expect(t.scheduler.pending).toBe(0);
      const free = Array.from({ length: MAX_DETECTING_CALLS }, () => t.gate.enter());
      expect(free.every((place) => 'leave' in place)).toBe(true);
    }
  });

  it('after a drop of the many-language session English listens beside the new one', async () => {
    const t = await switched();
    t.listener.send({ type: 'error', error: DROP });
    await t.session.close();
    const session = await t.open();
    t.hearing.send(started(0));
    t.english.send(started(0));
    t.english.send(says('partial', 0, [CLEAR, SURE]));
    t.hearing.send(ended(0, LETTERS));
    expect(t.short().at(-1)).toBe(`turn_ended 2 ${CLEAR}`);
    t.english.send(says('turn_ended', 0, [CLEAR, SURE]));
    t.scheduler.advance(2_000);
    t.hearing.send(started(1));
    t.english.send(says('turn_ended', 1, [CLEAR_2, SURE]));
    t.hearing.send(ended(1, LETTERS_2));
    expect(t.short().at(-1)).toBe(`turn_ended 3 ${CLEAR_2}`);
    expect(t.hearing.closed).toBe(1);
    expectRising(t.events);
    await session.close();
    expect(t.english.closed).toBe(2);
  });

  it('or alone, when English cannot open beside it or there is no place', async () => {
    for (const full of [true, false]) {
      const t = await switched();
      t.listener.send({ type: 'error', error: DROP });
      await t.session.close();
      if (full) for (let i = 0; i < MAX_DETECTING_CALLS; i += 1) t.gate.enter();
      else t.english.failNextOpen = REFUSED;
      await t.open();
      t.hearing.send(started(0));
      t.hearing.send(ended(0, LETTERS));
      expect(t.short().at(-1)).toBe(`turn_ended 2 ${LETTERS}`);
      expect(t.named('lang_beside_lost')).toMatchObject([
        { reason_code: full ? 'cap' : 'open_401' },
      ]);
    }
  });
});

describe('Tamil and English back and forth (ADR-069)', () => {
  const ASK = 'Can we switch back to Tamil?';
  const LONG = 'please check the weather in the city for me and tell me now';
  /** The English session ends a turn, sure of each word. */
  const asks = (t: Live, turnIndex: number, text = ASK, mean = 0.99) =>
    t.english.send({
      ...{ type: 'turn_ended', turnIndex, text },
      confidence: { mean, min: mean, lowWords: 0 },
      wordConfidences: text.split(' ').map(() => mean),
    });
  const switches = (t: Live) => t.order.filter((step) => step === 'onLanguage ta').length;

  /** In Tamil, then back in English, where a second listener is open. */
  async function returned(options?: Parameters<typeof setup>[0]) {
    const t = await setup(options);
    detectorFirst(t);
    t.english.send(ended(0, PARTIAL_WORDS));
    t.hears.start(1);
    t.hears.end(1, 'Speak English.', 'en');
    t.scheduler.advance(1_000);
    await flushMicrotasks();
    return t;
  }

  it('three times each way: every turn once, one listener after another', async () => {
    const t = await setup();
    const said: string[] = [];
    let english = -1;
    for (let round = 1; round <= 3; round += 1) {
      const tamil = `${TAMIL} ${round}`;
      english += 1;
      t.english.send(started(english));
      t.english.send(partial(english, PARTIAL_WORDS));
      t.hears.start(0);
      t.scheduler.advance(1_000);
      t.hears.end(0, tamil);
      t.english.send(ended(english, PARTIAL_WORDS));
      t.scheduler.advance(2_000);
      const back = `${LONG} ${round}`;
      english += 1;
      t.hears.start(1);
      t.english.send(started(english));
      t.scheduler.advance(1_000);
      asks(t, english, back);
      t.hears.end(1, `${LETTERS} ${LETTERS_2} நவ்`);
      await flushMicrotasks();
      const plain = `and what about number ${round}`;
      english += 1;
      t.english.send(started(english));
      t.scheduler.advance(1_000);
      asks(t, english, plain);
      said.push(tamil, back, plain);
      t.scheduler.advance(3_000);
    }
    expect(t.events.flatMap((e) => (e.type === 'turn_ended' ? [e.text] : []))).toEqual(said);
    expectRising(t.events);
    expect(switches(t)).toBe(3);
    expect([t.english.opens, t.listener.opens, t.listener.closed]).toEqual([1, 4, 3]);
    expect(t.named('lang_decision').map((e) => e.listener)).toEqual([1, 2, 3]);
    expect(t.named('lang_reverted')).toMatchObject(
      [1, 2, 3].map((listener) => ({ listener, reason_code: 'long' })),
    );
    await t.session.close();
    expect(t.named('lang_detect_off')).toMatchObject([{ listener: 4, reason_code: 'call_ended' }]);
    expect(t.scheduler.pending).toBe(0);
    expect(JSON.stringify(t.logger.events)).not.toMatch(/\p{Script=Tamil}|weather/iu);
  });

  it('asked for, while the other session is in the middle of the same words: sent once', async () => {
    const t = await returned();
    t.order.length = 0;
    const before = t.events.length;
    t.english.send(started(1));
    t.hears.start(0);
    t.scheduler.advance(1_000);
    t.hears.partial(0, 'Can we switch', 'en');
    asks(t, 1);
    expect(t.order).toEqual(['hearing ta', 'onLanguage ta', 'turn']);
    expect(t.listener.hints.at(-1)).toEqual(['en', 'ta']);
    t.scheduler.advance(200);
    t.hears.partial(0, 'Canvay switch back to', 'en');
    t.scheduler.advance(300);
    t.hears.end(0, 'Canvay switch back to', 'en');
    asks(t, 1); // a repeat
    expect(t.short().slice(before)).toEqual(['speech_started 2', `turn_ended 2 ${ASK}`]);
    t.hears.start(1);
    t.hears.end(1, TAMIL);
    expect(t.short().at(-1)).toBe(`turn_ended 4 ${TAMIL}`);
    expectRising(t.events);
    expect(t.named('lang_decision').at(-1)).toMatchObject({ first_turn: 'kept', asked: true });
  });

  it('and what is said later in that same turn goes out, without the request', async () => {
    const t = await returned();
    t.english.send(started(1));
    t.hears.start(0);
    t.hears.partial(0, 'Can we switch back to Tamil', 'en');
    asks(t, 1);
    const before = t.events.length;
    t.scheduler.advance(1_501);
    t.hears.partial(0, `Can we switch back to Tamil ${HALF}`);
    t.hears.end(0, `Can we switch back to Tamil ${TAMIL}`);
    expect(t.short().slice(before)).toEqual([
      'speech_started 3',
      `partial 3 ${HALF}`,
      `turn_ended 3 ${TAMIL}`,
    ]);
  });

  it('nor any piece of the request, however late or in whatever letters it is written', async () => {
    for (const end of ['Canvay switch back to', 'કેન વી સ્વિચ બેક ટુ તમિલ']) {
      for (const opened of [true, false]) {
        const t = await returned();
        t.english.send(started(1));
        // Without `opened` the listener's first audio comes late, and with it the whole turn.
        if (opened) {
          t.hears.start(0);
          t.hears.partial(0, 'Can we switch', 'en');
        }
        asks(t, 1);
        const before = t.events.length;
        t.scheduler.advance(500);
        if (!opened) t.hears.start(0);
        t.hears.partial(0, end, 'gu');
        t.scheduler.advance(1_000);
        t.hears.end(0, end, 'gu');
        expect(t.events).toHaveLength(before);
        t.hears.start(1);
        t.hears.end(1, TAMIL);
        expect(t.short().slice(before)).toEqual(['speech_started 4', `turn_ended 4 ${TAMIL}`]);
      }
    }
  });

  it('a request written anew in the turn that goes on: only the words after it', async () => {
    const t = await returned();
    t.english.send(started(1));
    t.hears.start(0);
    t.hears.partial(0, 'Can we switch back to Tamil', 'en');
    asks(t, 1);
    const before = t.events.length;
    t.scheduler.advance(1_600);
    t.hears.partial(0, 'કેન વી સ્વિચ બેક ટુ તમિલ', 'gu');
    expect(t.events).toHaveLength(before);
    t.hears.end(0, `કેન વી સ્વિચ બેક ટુ તમિલ ${TAMIL}`);
    expect(t.short().slice(before)).toEqual(['speech_started 3', `turn_ended 3 ${TAMIL}`]);
  });

  it('a Tamil sentence with English words in it, which the English model never heard', async () => {
    const t = await setup();
    const text = 'அந்த part எனக்கு புரியல அடுத்த part நாளைக்கு பார்க்கலாம் சொல்லு';
    t.english.send(started(0));
    t.hears.start(0);
    t.scheduler.advance(2_000);
    t.english.send(discarded(0));
    t.listener.send({
      ...{ type: 'turn_ended', turnIndex: 0, text, languages: tagged(text) },
      confidence: { mean: 0.89, min: 0.5, lowWords: 0 },
    });
    expect(switches(t)).toBe(1);
    expect(t.short().at(-1)).toBe(`turn_ended 1 ${text}`);
    expectRising(t.events);
  });

  it('a listener after a return knows the words the call was given before', async () => {
    const t = await setup();
    t.session.updateKeyterms?.(['Asha']);
    detectorFirst(t);
    t.english.send(ended(0, PARTIAL_WORDS));
    t.hears.start(1);
    t.hears.end(1, 'Speak English.', 'en');
    await flushMicrotasks();
    expect(t.listener.opens).toBe(2);
    expect(t.listener.keytermUpdates).toEqual([['Asha'], ['Asha']]);
  });

  it('the other session ended it first, or hears it a moment later: sent once too', async () => {
    const first = await returned();
    first.english.send(started(1));
    first.hears.start(0);
    first.hears.end(0, 'Canvay switch back to', 'en');
    asks(first, 1);
    first.scheduler.advance(100);
    first.hears.start(1); // a new sentence, at once
    first.hears.partial(1, HALF);
    first.hears.end(1, TAMIL);
    expect(first.short().slice(-4)).toEqual([
      `turn_ended 2 ${ASK}`,
      'speech_started 3',
      `partial 3 ${HALF}`,
      `turn_ended 3 ${TAMIL}`,
    ]);

    const later = await returned();
    later.english.send(started(1));
    asks(later, 1);
    later.scheduler.advance(100);
    later.hears.start(0);
    later.hears.end(0, ASK, 'en');
    expect(later.short().at(-1)).toBe(`turn_ended 2 ${ASK}`);
    later.scheduler.advance(2_000);
    later.hears.start(1);
    expect(later.short().at(-1)).toMatch(/^speech_started/);
  });

  it('asked in the English turn that was still open at the way back', async () => {
    const t = await setup();
    detectorFirst(t);
    t.hears.start(1);
    t.hears.end(1, 'Speak English.', 'en');
    t.scheduler.advance(BACK_WAIT_MS);
    await flushMicrotasks();
    const words = [...PARTIAL_WORDS.split(' '), ...ASK.split(' ')];
    t.english.send({
      ...{ type: 'turn_ended', turnIndex: 0, text: words.join(' ') },
      confidence: { mean: 0.5, min: 0.1, lowWords: 2 },
      wordConfidences: words.map((_, index) => (index < 2 ? 0.1 : 0.99)),
    });
    expect(t.short().at(-1)).toBe(`turn_ended 2 ${ASK}`);
    expect(switches(t)).toBe(2);
  });

  it.each<[string, (t: Live) => void, Parameters<typeof setup>[0]?]>([
    ['the model is not sure', (t) => asks(t, 1, ASK, 0.79)],
    ['it is for the agent', (t) => asks(t, 1, 'Write it in Tamil.')],
    ['it is the agent’s own voice', (t) => asks(t, 1), { ownVoice: (text) => text === ASK }],
    [
      'the listener is gone',
      (t) => {
        t.listener.send({ type: 'error', error: DROP });
        asks(t, 1);
      },
    ],
  ])('not when %s: only a turn', async (_name, say, options) => {
    const t = await returned(options);
    t.english.send(started(1));
    const before = t.events.length;
    say(t);
    expect(switches(t)).toBe(1);
    expect(t.events).toHaveLength(before + 1);
    expect(t.events.at(-1)).toMatchObject({ type: 'turn_ended', turnIndex: 2 });
  });

  it('nor over the agent', async () => {
    const t = await returned({ ownVoice: () => false });
    t.audible.now = true;
    t.english.send(started(1));
    t.audible.now = false;
    asks(t, 1);
    expect(switches(t)).toBe(1);
  });

  it('asked for at the start of a call too; when the switch throws it is one English turn', async () => {
    const t = await setup();
    t.english.send(started(0));
    asks(t, 0);
    expect(switches(t)).toBe(1);
    const failing = await setup({
      onLanguage: () => {
        throw new Error('no voice');
      },
    });
    failing.english.send(started(0));
    asks(failing, 0);
    expect(failing.short()).toEqual(['speech_started 0', `turn_ended 0 ${ASK}`]);
    expect(failing.named('lang_detect_off')).toMatchObject([{ reason_code: 'switch_failed' }]);
  });

  it('after a return a sentence of both the English model heard well is not enough', async () => {
    const t = await returned();
    const mixed = { codes: ['ta'], words: 7, byCode: { ta: 6, en: 1 } };
    const text = `${TAMIL} ok`;
    t.hears.start(0);
    t.english.send({
      ...{ type: 'partial', turnIndex: 9, text: 'so we can do it now' },
      wordConfidences: [1, 1, 1, 1, 1, 0.9],
    });
    t.listener.send({
      ...{ type: 'turn_ended', turnIndex: 0, text, languages: mixed },
      confidence: { mean: 0.95, min: 0.9, lowWords: 0 },
    });
    expect(switches(t)).toBe(1);
    t.english.send(ended(9, 'so we can do it now'));
    t.scheduler.advance(5_000);
    t.hears.start(1);
    t.hears.end(1, TAMIL);
    expect(switches(t)).toBe(2);
  });

  it('no place, no pause or no listener after a return: the call stays in English', async () => {
    const full = await setup();
    detectorFirst(full);
    full.english.send(ended(0, PARTIAL_WORDS));
    // The breaker stops the next listener; the present ones are not touched.
    full.gate.failed(429);
    full.hears.start(1);
    full.hears.end(1, 'Speak English.', 'en');
    expect(full.named('lang_detect_off')).toMatchObject([{ listener: 2, reason_code: 'breaker' }]);
    expect(full.listener.opens).toBe(1);

    const refused = await setup();
    detectorFirst(refused);
    refused.english.send(ended(0, PARTIAL_WORDS));
    refused.listener.failNextOpen = {
      code: 'provider_error',
      recoverable: true,
      providerStatus: 429,
    };
    refused.hears.start(1);
    refused.hears.end(1, 'Speak English.', 'en');
    await flushMicrotasks();
    expect(refused.named('lang_detect_off')).toMatchObject([
      { listener: 2, reason_code: 'open_429' },
    ]);
    for (const t of [full, refused]) {
      t.english.send(started(1));
      asks(t, 1);
      expect(t.short().at(-1)).toBe(`turn_ended 2 ${ASK}`);
      expect(switches(t)).toBe(1);
      expect(t.english.closed).toBe(0);
      expect(t.scheduler.pending).toBe(0);
    }
  });

  it('the place it gives back is its own again, also with all others taken', async () => {
    const gate = new LanguageDetectGate(() => 0);
    for (let i = 1; i < MAX_DETECTING_CALLS; i += 1) gate.enter();
    const t = await returned({ gate });
    expect(t.listener.opens).toBe(2);
    expect(gate.enter()).toEqual({ refused: 'cap' });
    await t.session.close();
    expect('leave' in gate.enter()).toBe(true);
  });

  it('the voice was lost: hearing goes back, and nothing listens again', async () => {
    const t = await returned({ undo: () => false });
    expect(t.named('lang_hearing_back')).toHaveLength(1);
    expect(t.listener.opens).toBe(1);
    expect(t.scheduler.pending).toBe(0);
  });

  it('late events of the first listener are not heard in the second Tamil part', async () => {
    const t = await returned();
    t.hears.start(0);
    t.hears.end(0, TAMIL);
    const before = t.events.length;
    t.listener.sinks[0]!(started(9));
    t.listener.sinks[0]!(ended(9, 'late'));
    t.listener.sinks[0]!({ type: 'error', error: DROP });
    expect(t.events).toHaveLength(before);
  });

  it('English breaks beside in the second Tamil part: opened again, and back once more', async () => {
    const t = await returned();
    t.hears.start(0);
    t.hears.end(0, TAMIL);
    t.english.send({ type: 'error', error: DROP });
    await flushMicrotasks();
    expect([t.english.opens, t.english.closed]).toEqual([2, 1]);
    t.hears.start(1);
    t.hears.end(1, 'Speak English.', 'en');
    await flushMicrotasks();
    expect(t.listener.opens).toBe(3);
    t.english.send(started(0));
    asks(t, 0);
    expect(switches(t)).toBe(3);
    expect(t.events.some((e) => e.type === 'error')).toBe(false);
    expectRising(t.events);
  });

  it('a drop in the second Tamil part goes on in Tamil; one after a return ends the listening', async () => {
    const t = await returned();
    t.hears.start(0);
    t.hears.end(0, TAMIL);
    t.listener.send({ type: 'error', error: DROP });
    await t.session.close();
    const session = await t.open();
    t.hearing.send(started(0));
    t.hearing.send(ended(0, 'ஸ்பீக் இங்கிலீஷ்'));
    await flushMicrotasks();
    expect([t.hearing.opens, t.hearing.closed, t.listener.opens]).toEqual([1, 1, 3]);
    t.english.send({ type: 'error', error: DROP });
    expect(t.named('lang_detect_off')).toMatchObject([
      { listener: 3, reason_code: 'english_ended' },
    ]);
    await session.close();
    await t.open();
    t.english.send(started(0));
    asks(t, 0);
    expect(t.listener.opens).toBe(3);
    expect(t.short().at(-1)).toMatch(new RegExp(`^turn_ended \\d+ Can we`));
    expectRising(t.events);
  });

  it('counts the audio of every listener, and of English beside', async () => {
    const t = await setup();
    const second = () => t.session.sendAudio(new Int16Array(16_000));
    second(); // the first listener
    detectorFirst(t);
    second(); // English beside
    t.english.send(ended(0, PARTIAL_WORDS));
    t.hears.start(1);
    t.hears.end(1, 'Speak English.', 'en');
    second(); // the second listener, still opening
    await flushMicrotasks();
    t.session.updateKeyterms?.(['Asha']);
    expect(t.listener.keytermUpdates.at(-1)).toEqual(['Asha']);
    expect(t.usage?.detectAudioMs()).toBe(3_000);
  });
});
