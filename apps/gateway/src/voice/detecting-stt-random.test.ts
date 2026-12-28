import { describe, expect, it } from 'vitest';

import { ManualScheduler, recordingLogger } from '../calls/testing';

import { LanguageDetectGate, MAX_DETECTING_CALLS, createDetectingStt } from './detecting-stt';
import { DECIDER } from './language-decider';
import { HOLD_MS } from './live-route';
import { VoiceProviderError, type SttEvent, type SttProvider, type SttSession } from './types';

/** The same numbers for the same seed (mulberry32). */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Kind = 'english' | 'many';
type Turn = Exclude<SttEvent, { type: 'error' }>;

/** One provider session, which says random but well-formed turns, and sometimes repeats itself. */
class Line {
  closed = false;
  samples = 0;
  terms: readonly string[] = [];
  index = -1;
  open = false;
  /** When its latest turn began. */
  startedAt = 0;
  private words: string[] = [];
  private lastEvent: Turn | undefined;

  constructor(
    readonly kind: Kind,
    readonly send: (event: SttEvent) => void,
    private readonly random: () => number,
    private readonly word: (kind: Kind) => string,
    private readonly now: () => number,
  ) {}

  next(): Turn {
    const { random } = this;
    if (this.lastEvent !== undefined && random() < 0.08) return this.lastEvent;
    if (!this.open) {
      this.open = true;
      this.startedAt = this.now();
      this.index += random() < 0.1 ? 2 : 1;
      this.words = [];
      if (random() < 0.8) return this.say({ type: 'speech_started', turnIndex: this.index });
    }
    if (random() < 0.15) this.words.splice(Math.floor(random() * this.words.length), 1);
    const more = 1 + Math.floor(random() * 5);
    for (let count = 0; count < more; count += 1) this.words.push(this.word(this.kind));
    if (random() < 0.5) return this.say({ type: 'partial', turnIndex: this.index, ...this.said() });
    this.open = false;
    return random() < 0.15
      ? this.say({ type: 'speech_discarded', turnIndex: this.index })
      : this.say({
          type: 'turn_ended',
          turnIndex: this.index,
          ...this.said(),
          confidence: { mean: 0.95, min: 0.9, lowWords: 0 },
        });
  }

  private say(event: Turn): Turn {
    this.lastEvent = event;
    return event;
  }

  private said() {
    const { words, random } = this;
    const sure = random() < 0.8 ? 0.99 : 0.5;
    const asks = this.kind === 'many' ? '. Speak English' : '. Switch to Tamil';
    return {
      text: words.join(' ') + (random() < 0.1 ? asks : ''),
      languages: { codes: ['ta'], words: words.length, byCode: { ta: words.length } },
      ...(random() < 0.95 && { wordConfidences: words.map(() => sure) }),
    };
  }
}

async function call(seed: number) {
  const random = numbers(seed);
  const chance = (of: number) => random() < of;
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const gate = new LanguageDetectGate(() => scheduler.now());
  const lines: Line[] = [];
  let spoken = 0;
  const word = (kind: Kind) => (kind === 'many' ? `சொல்${(spoken += 1)}` : `word${(spoken += 1)}`);
  const settle = async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
  };

  /** Opens that still wait. */
  let waiting: (() => void)[] = [];
  let calm = true;
  let switches = 1;
  const provider = (kind: Kind): SttProvider => ({
    name: kind,
    open: (onEvent) =>
      new Promise<SttSession>((resolve, reject) => {
        const open = () => {
          const line = new Line(kind, onEvent, random, word, () => scheduler.now());
          lines.push(line);
          resolve({
            sendAudio: (samples) => void (line.samples += samples.length),
            updateKeyterms: (terms) => void (line.terms = terms),
            updateLanguageHints: () => undefined,
            close: () => {
              line.closed = true;
              return Promise.resolve();
            },
          });
        };
        if (calm) return open();
        waiting.push(() => {
          if (chance(0.15))
            reject(new VoiceProviderError({ code: 'connection_lost', recoverable: chance(0.7) }));
          else open();
        });
      }),
  });
  const stt = createDetectingStt({
    english: provider('english'),
    detector: provider('many'),
    onMainKey: () => true,
    gate,
    scheduler,
    logger,
    hearingIn: () => provider('many'),
  });
  stt.attachCall!({
    callId: 'call_a',
    agentAudible: () => false,
    ownVoice: () => chance(0.05),
    onLanguage: () => {
      if (calm) return;
      if (chance(0.03)) throw new Error('no voice');
      switches += 1;
    },
    undoLanguage: () => {
      if (chance(0.05)) throw new Error('no undo');
      return true;
    },
  });

  let session: SttSession | undefined;
  let over = false;
  let last = -1;
  let hangUpAtTurn = false;
  const ends = new Set<number>();
  const sent = new Set<string>();
  const controller = new AbortController();
  /** When each finished turn of the session that hears the call must have gone out. */
  let due: number[] = [];
  /** Turns that may go out or not: their words are the last ones before a change. */
  let spare = 0;
  const back = () => stt.name === 'english';
  let failed = false;
  /** Collected, as the code under test catches what its call throws. */
  const wrong: string[] = [];
  const check = (right: boolean, rule: string) => {
    if (!right) wrong.push(rule);
  };
  const onEvent = (event: SttEvent) => {
    check(!over, 'nothing after the end');
    if (event.type === 'error') {
      failed = true;
      return;
    }
    check(event.turnIndex >= last, 'rising');
    last = event.turnIndex;
    if (event.type !== 'turn_ended' && event.type !== 'speech_discarded') {
      check(!ends.has(event.turnIndex), 'nothing of a turn after its end');
      return;
    }
    check(!ends.has(event.turnIndex), 'one end');
    ends.add(event.turnIndex);
    const at = due.shift();
    if (at === undefined) check((spare -= 1) >= 0, 'an end nobody said');
    else check(scheduler.now() <= at, 'late');
    if (event.type === 'turn_ended')
      for (const one of event.text.match(/(?:சொல்|word)\d+/g) ?? []) {
        check(!sent.has(one), 'a word sent twice');
        sent.add(one);
      }
    if (event.type === 'turn_ended' && hangUpAtTurn) {
      over = true;
      due = [];
      void session?.close();
    }
  };
  let plain = false;
  const open = async () => {
    const opening = stt.open(onEvent, controller.signal);
    session = undefined;
    for (let tries = 0; tries < 6 && session === undefined; tries += 1) {
      await settle();
      const [first, ...rest] = waiting;
      waiting = rest;
      first?.();
      session = await Promise.race([
        opening.catch(() => undefined),
        settle().then(() => undefined),
      ]);
    }
    return session;
  };

  await open();
  await settle();
  // The switch: one Tamil sentence.
  const [english, listener] = lines;
  english!.send({ type: 'speech_started', turnIndex: 0 });
  listener!.send({ type: 'speech_started', turnIndex: 0 });
  scheduler.advance(2_000);
  due = [scheduler.now()];
  const text = Array.from({ length: 6 }, () => word('many')).join(' ');
  listener!.send({
    type: 'turn_ended',
    turnIndex: 0,
    text,
    languages: { codes: ['ta'], words: 6, byCode: { ta: 6 } },
    confidence: { mean: 0.95, min: 0.9, lowWords: 0 },
  });
  expect(logger.names()).toContain('lang_decision');
  const next = new Map<Line, number>([[listener!, 0]]);
  calm = false;
  /** A turn begun until then may be about the words before the last change. */
  let unsure = 0;

  for (let step = 0; step < 600 && !over; step += 1) {
    const what = random();
    const wasBack = back();
    const live = lines.filter((line) => !line.closed);
    const line = live[Math.floor(random() * live.length)];
    if (what < 0.65 && line !== undefined) {
      const event = line.next();
      const ended = next.get(line) ?? -1;
      const end = event.type === 'turn_ended' || event.type === 'speech_discarded';
      if (end && event.turnIndex > ended) {
        next.set(line, event.turnIndex);
        if (line.kind === (wasBack ? 'english' : 'many')) {
          if (line.startedAt <= unsure) spare += 1;
          else due.push(scheduler.now() + (wasBack ? HOLD_MS : 300));
        }
      }
      // The sentence that switches the call is a turn of the other session.
      const before = spare;
      if (wasBack && line.kind === 'many') spare += 1;
      line.send(event);
      if (wasBack && back()) spare = Math.min(spare, before);
    } else if (what < 0.652 && line !== undefined) {
      line.send({ type: 'error', error: { code: 'connection_lost', recoverable: chance(0.8) } });
      if (line.kind === 'english' && !wasBack) expect(failed, 'only beside').toBe(false);
    } else if (what < 0.82) scheduler.advance(Math.floor(random() * 700));
    else if (what < 0.88) session!.sendAudio(new Int16Array(320));
    else if (what < 0.899) session!.updateKeyterms!([String(step)]);
    else if (what < 0.902) hangUpAtTurn = true;
    else {
      waiting.shift()?.();
      await settle();
    }
    if (back() !== wasBack) {
      // On the way to English every turn is out; the other way the Tamil sentence took its place.
      if (!wasBack) check(due.length === 0, 'a turn lost on the way back');
      due = [];
      spare = 0;
      unsure = scheduler.now() + (wasBack && line?.kind === 'english' ? DECIDER.spanMs : 0);
    }
    expect(
      due.every((at) => at >= scheduler.now()),
      'a turn is late',
    ).toBe(true);
    if (failed && !over) {
      // The pipeline closes the broken session, and opens another.
      failed = false;
      due = [];
      await session!.close();
      if ((await open()) === undefined) break;
      // The English chain alone hears the call from here, as it hears any English call.
      plain = back() || logger.names().includes('lang_hearing_fallback');
      if (plain) break;
    }
  }
  over = true;
  if (chance(0.5)) controller.abort();
  await session?.close();
  for (const one of waiting) one();
  await settle();
  const { pending } = scheduler;
  scheduler.advance(10 * 60_000); // the pause after failures is over
  if (!plain) for (const line of lines) line.send(line.next());
  return { pending, switches, logger, gate, lines, wrong };
}

describe('two hearing sessions in any order (ADR-069)', () => {
  it('lose no turn, send none twice, and leave nothing open', async () => {
    const seen = new Set<string>();
    const wrong: string[] = [];
    let most = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      try {
        const { pending, switches, logger, gate, lines, wrong: rules } = await call(seed);
        most = Math.max(most, switches);
        expect(rules).toEqual([]);
        for (const name of logger.names()) seen.add(name);
        expect(
          lines.filter((line) => !line.closed).map((l) => l.kind),
          'open sessions',
        ).toEqual([]);
        expect(pending, 'timers').toBe(0);
        const places = Array.from({ length: MAX_DETECTING_CALLS }, () => gate.enter());
        expect(
          places.every((place) => 'leave' in place),
          'places',
        ).toBe(true);
        expect(JSON.stringify(logger.events)).not.toMatch(/சொல்|word\d/);
      } catch (error) {
        wrong.push(`${seed}: ${String(error).slice(0, 400).replace(/\s+/g, ' ')}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(most).toBeGreaterThan(5);
    expect([...seen]).toEqual(
      expect.arrayContaining(['lang_hearing_back', 'lang_beside_lost', 'lang_hearing_back_failed']),
    );
  });
});
