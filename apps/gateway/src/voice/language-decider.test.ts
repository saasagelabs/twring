import { describe, expect, it } from 'vitest';

import type { SwitchLanguage } from '@twring/contracts';

import clips from '../../test/fixtures/language-clips.json';

import {
  LanguageDecider,
  SwitchWatch,
  asksForEnglish,
  asksForLanguage,
  countWords,
  englishVoiceReads,
  scriptShare,
  writtenIn,
  type Judgement,
} from './language-decider';
import type { SttEvent } from './types';

interface Heard {
  /** Words per language, as the many-language model tagged them. */
  byCode: Record<string, number>;
  /** All its words, when some carry no tag. */
  words?: number;
  confidence?: number;
  englishWords: number;
  englishConfidence?: number;
  agentAudible?: boolean;
}

const summary = (mean: number) => ({ mean, min: mean, lowWords: 0 });
const text = (words: number) => Array.from({ length: words }, () => 'word').join(' ');

/** Both models hear one-second turns, two seconds apart, on a hand-driven clock. */
function harness() {
  let now = 0;
  let index = 0;
  const decider = new LanguageDecider(() => now);
  const say = (heard: Heard): Judgement => {
    const turnIndex = index++;
    now += 2_000;
    const words = heard.words ?? Object.values(heard.byCode).reduce((a, b) => a + b, 0);
    if (heard.englishWords > 0) decider.english({ type: 'speech_started', turnIndex });
    decider.detector({ type: 'speech_started', turnIndex }, () => heard.agentAudible === true);
    now += 1_000;
    if (heard.englishWords > 0)
      decider.english({
        type: 'turn_ended',
        turnIndex,
        text: text(heard.englishWords),
        ...(heard.englishConfidence !== undefined && {
          confidence: summary(heard.englishConfidence),
        }),
      });
    const turn = decider.detector(
      {
        type: 'turn_ended',
        turnIndex,
        text: text(words),
        confidence: summary(heard.confidence ?? 0.95),
        languages: { codes: Object.keys(heard.byCode), words, byCode: heard.byCode },
      },
      () => false,
    );
    now += 500;
    return decider.judge(turn!);
  };
  return { decider, say, clock: { advance: (ms: number) => (now += ms) } };
}

const foreign = (language: string, words: number): Heard => ({
  byCode: { [language]: words },
  englishWords: 1,
  englishConfidence: 0.5,
});
const english = (words: number): Heard => ({
  byCode: { en: words },
  englishWords: words,
  englishConfidence: 0.98,
});

describe('one turn', () => {
  it.each<[string, Heard, Partial<Judgement>]>([
    ['five words of Hindi, English lost', foreign('hi', 5), { countable: true, foreign: 'hi' }],
    ['four words never count', foreign('hi', 4), { countable: false }],
    ['four English words never count', english(4), { countable: false, english: false }],
    ['five English words do', english(5), { countable: true, english: true }],
    [
      'a turn over the agent never counts',
      { ...foreign('hi', 9), agentAudible: true },
      { countable: false },
    ],
    ['confidence at 0.80 counts', { ...foreign('hi', 9), confidence: 0.8 }, { foreign: 'hi' }],
    [
      'confidence under 0.80 does not',
      { ...foreign('hi', 9), confidence: 0.79 },
      { countable: false },
    ],
    ['a language Twring cannot decide', foreign('sl', 9), { countable: false }],
    ['Indonesian is never decided', foreign('id', 9), { countable: false }],
    [
      'half the words in the language is enough',
      { ...foreign('hi', 5), byCode: { hi: 5, en: 5 } },
      { foreign: 'hi' },
    ],
    [
      'less than half is not',
      { ...foreign('hi', 5), byCode: { hi: 4, en: 5 } },
      { countable: true, english: false },
    ],
    [
      'untagged words count against the share',
      { ...foreign('hi', 5), words: 11 },
      { countable: true },
    ],
    [
      'English model at 60% of the words is lost',
      { byCode: { es: 7, en: 3 }, englishWords: 6, englishConfidence: 0.99 },
      { foreign: 'es' },
    ],
    [
      'English model over 60% and sure is not lost',
      { byCode: { es: 7, en: 3 }, englishWords: 7, englishConfidence: 0.85 },
      { countable: true },
    ],
    [
      'English model over 60% but unsure is lost',
      { byCode: { es: 7, en: 3 }, englishWords: 10, englishConfidence: 0.84 },
      { foreign: 'es' },
    ],
    [
      'English model over 60% with no confidence says nothing',
      { byCode: { es: 7, en: 3 }, englishWords: 10 },
      { countable: true },
    ],
    [
      '80% of the words is enough alone, however sure the English model is',
      { byCode: { hi: 8, en: 2 }, englishWords: 10, englishConfidence: 0.99 },
      { foreign: 'hi' },
    ],
    [
      'one word with a stray tag does not spoil an English turn',
      { byCode: { en: 9, sl: 1 }, englishWords: 10, englishConfidence: 0.99 },
      { countable: true, english: true },
    ],
    [
      'English at exactly 90%, 80% and 0.85 is English',
      { byCode: { en: 9, hi: 1 }, englishWords: 8, englishConfidence: 0.85 },
      { english: true, countable: true },
    ],
    [
      'under 90% English tags is not',
      { byCode: { en: 8, hi: 2 }, englishWords: 10, englishConfidence: 0.99 },
      { english: false },
    ],
    [
      'under 80% of the words in English is not',
      { byCode: { en: 10 }, englishWords: 7, englishConfidence: 0.99 },
      { english: false },
    ],
    [
      'an unsure English model is not',
      { byCode: { en: 10 }, englishWords: 10, englishConfidence: 0.84 },
      { english: false },
    ],
  ])('%s', (_name, heard, expected) => {
    const judged = harness().say(heard);
    expect(judged).toMatchObject(expected);
    if (!('foreign' in expected)) expect(judged.foreign).toBeUndefined();
    expect(judged.decision).toBeUndefined();
  });
});

describe('a call', () => {
  const decisions = (turns: Heard[]) => {
    const t = harness();
    return turns.map((turn) => t.say(turn).decision);
  };
  const HI = { type: 'takeover', language: 'hi' };

  it('switches at the second clear turn in a row', () => {
    expect(decisions([foreign('hi', 6), foreign('hi', 6)])).toEqual([undefined, HI]);
  });

  it('waits for 12 words in the run', () => {
    expect(decisions([foreign('hi', 5), foreign('hi', 6), foreign('hi', 5)])).toEqual([
      undefined,
      undefined,
      HI,
    ]);
  });

  it('never decides on greetings, however many', () => {
    const greetings = Array.from({ length: 8 }, () => foreign('hi', 2));
    expect(decisions(greetings).every((d) => d === undefined)).toBe(true);
  });

  it('a short turn or one over the agent does not break a run', () => {
    expect(
      decisions([
        foreign('hi', 7),
        foreign('sl', 2),
        { ...foreign('es', 7), agentAudible: true },
        foreign('hi', 7),
      ]).at(-1),
    ).toEqual(HI);
  });

  it('another language starts the run again', () => {
    expect(
      decisions([foreign('pt', 8), foreign('es', 8), foreign('pt', 8), foreign('pt', 8)]),
    ).toEqual([undefined, undefined, undefined, { type: 'takeover', language: 'pt' }]);
  });

  it('a turn half in the language without proof leaves the run, a mostly English one breaks it', () => {
    const half: Heard = { byCode: { hi: 5, en: 3 }, englishWords: 8, englishConfidence: 0.95 };
    const mostlyEnglish: Heard = { ...half, byCode: { hi: 3, en: 5 } };
    expect(decisions([foreign('hi', 8), half, foreign('hi', 8)])).toEqual([
      undefined,
      undefined,
      HI,
    ]);
    expect(decisions([foreign('hi', 8), mostlyEnglish, foreign('hi', 8)]).at(-1)).toBeUndefined();
  });

  it('needs three in a row once an English turn was heard, before or between', () => {
    const [a, b, c] = [foreign('hi', 8), foreign('hi', 8), foreign('hi', 8)];
    expect(decisions([english(8), a, b, c])).toEqual([undefined, undefined, undefined, HI]);
    expect(decisions([a, english(8), b, c, a]).slice(-3)).toEqual([undefined, undefined, HI]);
  });

  it('is English after 25 words over 3 turns', () => {
    expect(decisions([english(9), english(8), english(8)])).toEqual([
      undefined,
      undefined,
      { type: 'english' },
    ]);
    expect(decisions([english(20), english(20)]).at(-1)).toBeUndefined();
    expect(decisions([english(8), english(8), english(8)]).at(-1)).toBeUndefined();
  });

  it('is not English when one turn was clearly another language', () => {
    const t = harness();
    t.say(foreign('hi', 8));
    for (let i = 0; i < 4; i += 1) expect(t.say(english(12)).decision).toBeUndefined();
    expect(t.decider.windowEnd()).toEqual({ type: 'mixed', language: 'hi' });
  });

  it('ends without a decision when neither language was clear', () => {
    const t = harness();
    expect(t.decider.windowEnd()).toEqual({ type: 'window_end' });
    t.say(foreign('hi', 8));
    expect(t.decider.windowEnd()).toEqual({ type: 'window_end' });
  });
});

describe('matching the two models in time', () => {
  const ended = (turnIndex: number, words: number, mean?: number): SttEvent => ({
    type: 'turn_ended',
    turnIndex,
    text: text(words),
    ...(mean !== undefined && { confidence: summary(mean) }),
  });
  function clocked() {
    let now = 0;
    const decider = new LanguageDecider(() => now);
    return { decider, at: (ms: number) => (now = ms) };
  }
  const hindi: SttEvent = {
    type: 'turn_ended',
    turnIndex: 0,
    text: text(8),
    confidence: summary(0.95),
    languages: { codes: ['hi'], words: 8, byCode: { hi: 8 } },
  };

  it('counts only what the English model heard within half a second of the turn', () => {
    const { decider, at } = clocked();
    at(0);
    decider.english(ended(0, 20, 0.99)); // an earlier turn
    at(2_000);
    decider.detector({ type: 'speech_started', turnIndex: 0 }, () => false);
    at(3_000);
    const turn = decider.detector(hindi, () => false)!;
    at(3_400);
    decider.english(ended(1, 3, 0.9)); // ended a little later than the detector's
    at(3_500);
    expect(decider.judge(turn)).toMatchObject({ englishWords: 3, foreign: 'hi' });
  });

  const halfHindi: SttEvent = {
    ...hindi,
    languages: { codes: ['hi', 'en'], words: 8, byCode: { hi: 5, en: 3 } },
  };

  it('counts the new words of an English turn that began long before', () => {
    const { decider, at } = clocked();
    decider.english({ type: 'partial', turnIndex: 0, text: text(10) });
    at(2_000);
    decider.detector({ type: 'speech_started', turnIndex: 0 }, () => false);
    at(3_000);
    decider.english({ type: 'partial', turnIndex: 0, text: text(17) });
    const turn = decider.detector(halfHindi, () => false)!;
    at(3_500);
    const judged = decider.judge(turn);
    // Its confidence is not known while it goes on, so it proves nothing yet.
    expect(judged).toMatchObject({ englishWords: 7, english: false, englishPending: true });
    expect(judged.englishConfidence).toBeUndefined();
    expect(judged.foreign).toBeUndefined();
  });

  it('keeps what the English model heard before it dropped a turn, and ignores repeated ends', () => {
    const { decider, at } = clocked();
    decider.english({ type: 'partial', turnIndex: 0, text: text(8) });
    decider.english({ type: 'speech_discarded', turnIndex: 0 });
    const turn = decider.detector(halfHindi, () => false)!;
    expect(decider.detector(halfHindi, () => false)).toBeUndefined();
    at(500);
    const judged = decider.judge(turn);
    expect(judged).toMatchObject({ englishWords: 8, englishPending: false });
    expect(judged.foreign).toBeUndefined();
  });

  it('a turn heard late from kept audio is matched with the words spoken then', () => {
    const { decider, at } = clocked();
    at(500);
    decider.english({ type: 'partial', turnIndex: 0, text: text(4) });
    at(2_000);
    decider.english(ended(0, 8, 0.97));
    decider.replayed(2_000);
    at(2_600);
    decider.detector({ type: 'speech_started', turnIndex: 0 }, () => false);
    const turn = decider.detector(halfHindi, () => false)!;
    at(3_100);
    const judged = decider.judge(turn);
    expect(judged).toMatchObject({ englishWords: 8, englishConfidence: 0.97 });
    expect(judged.foreign).toBeUndefined();
    // Long after the replay, a turn begins when it is heard.
    at(9_000);
    decider.detector({ type: 'speech_started', turnIndex: 1 }, () => false);
    const next = decider.detector({ ...hindi, turnIndex: 1 }, () => false);
    expect(next?.startedAt).toBe(9_000);
  });

  it('counts no English word twice when two turns come out of kept audio together', () => {
    const { decider, at } = clocked();
    at(1_000);
    decider.english(ended(0, 6, 0.9));
    at(3_000);
    decider.replayed(3_000);
    at(3_200);
    decider.detector({ type: 'speech_started', turnIndex: 0 }, () => false);
    const first = decider.detector(hindi, () => false)!;
    at(3_400);
    decider.detector({ type: 'speech_started', turnIndex: 1 }, () => false);
    at(3_700);
    expect(decider.judge(first).englishWords).toBe(6);
    at(4_400);
    decider.english(ended(1, 3, 0.9));
    const second = decider.detector({ ...hindi, turnIndex: 1 }, () => false)!;
    at(4_900);
    expect(decider.judge(second).englishWords).toBe(3);
  });

  it('gives the English words between two close turns to the first only', () => {
    const { decider, at } = clocked();
    decider.detector({ type: 'speech_started', turnIndex: 0 }, () => false);
    at(1_000);
    const first = decider.detector(hindi, () => false)!;
    at(1_300);
    decider.english(ended(0, 6, 0.9));
    at(1_600);
    decider.detector({ type: 'speech_started', turnIndex: 1 }, () => false);
    expect(decider.judge(first).englishWords).toBe(6);
    at(2_600);
    const second = decider.detector({ ...hindi, turnIndex: 1 }, () => false)!;
    at(3_100);
    expect(decider.judge(second).englishWords).toBe(0);
  });

  it('starts nothing from a discarded detector turn or an error', () => {
    const { decider } = clocked();
    decider.detector({ type: 'speech_started', turnIndex: 0 }, () => true);
    expect(
      decider.detector({ type: 'speech_discarded', turnIndex: 0 }, () => true),
    ).toBeUndefined();
    const error = { code: 'connection_lost', recoverable: true } as const;
    expect(decider.detector({ type: 'error', error }, () => true)).toBeUndefined();
    const next = decider.detector({ ...hindi, turnIndex: 1 }, () => false);
    expect(next?.agentAudible).toBe(false);
  });
});

it('countWords leaves bare punctuation out', () => {
  expect(countWords("  which one's -- failed? ... ")).toBe(3);
  expect(countWords('.')).toBe(0);
});

/**
 * Recorded answers of both models to made-up sentences in synthetic voices, clean and with noise
 * (`talk`: over an English television). A clip the model split into several turns is one here, and
 * the word counts of the three clips with two or more languages were read from their text.
 */
describe('recorded clips', () => {
  const hear = (clip: (typeof clips)[number]): Heard => ({
    byCode: Object.fromEntries(Object.entries(clip.byCode)),
    confidence: clip.confidence,
    englishWords: clip.englishWords,
    ...(clip.englishConfidence !== undefined && { englishConfidence: clip.englishConfidence }),
  });

  it.each(clips.filter((clip) => clip.lang !== 'en').map((clip) => [clip.clip, clip] as const))(
    '%s is clearly not English, and a second one switches',
    (_name, clip) => {
      const t = harness();
      expect(t.say(hear(clip))).toMatchObject({ foreign: clip.lang, english: false });
      expect(t.say(hear(clip)).decision).toEqual({ type: 'takeover', language: clip.lang });
    },
  );

  it.each(clips.filter((clip) => clip.lang === 'en').map((clip) => [clip.clip, clip] as const))(
    '%s is never another language',
    (_name, clip) => {
      expect(harness().say(hear(clip)).foreign).toBeUndefined();
    },
  );

  it('the English clips in a row are an English call', () => {
    const t = harness();
    const last = clips.filter((clip) => clip.lang === 'en').map((clip) => t.say(hear(clip)));
    expect(last.findIndex((judged) => judged.decision?.type === 'english')).toBe(2);
  });
});

describe('one sentence is enough on a live call (ADR-069)', () => {
  const TAMIL = ['எனக்கு', 'நாளைக்கு', 'சென்னையில்', 'மழை', 'பெய்யுமா,', 'கொஞ்சம்', 'சொல்லுங்க'];
  const LATIN = ['please', 'check', 'the', 'weather', 'today'];
  interface Said {
    ta: number;
    en?: number;
    /** Words written in Latin letters though tagged `ta`. */
    latin?: number;
    confidence?: number;
    agentAudible?: boolean;
  }
  const line = ({ ta, en = 0, latin = 0 }: Said) =>
    [...TAMIL.slice(0, ta - latin), ...LATIN.slice(0, en + latin)].join(' ');
  function live() {
    const now = { ms: 0 };
    const decider = new LanguageDecider(() => now.ms);
    let index = 0;
    const start = (said: Said) => {
      const turnIndex = index++;
      decider.detector({ type: 'speech_started', turnIndex }, () => said.agentAudible === true);
      const languages = {
        codes: ['ta'],
        words: said.ta + (said.en ?? 0),
        byCode: { ta: said.ta, en: said.en ?? 0 },
      };
      return { turnIndex, text: line(said), languages };
    };
    return {
      now,
      decider,
      partial: (said: Said) => {
        decider.detector({ type: 'partial', ...start(said) }, () => false);
        return decider.liveSoFar();
      },
      end: (said: Said) => {
        const heard = start(said);
        const turn = decider.detector(
          { type: 'turn_ended', ...heard, confidence: summary(said.confidence ?? 0.95) },
          () => false,
        );
        return decider.takeoverNow(turn!, heard.text)?.language;
      },
    };
  }

  it.each<[string, Said, string | undefined]>([
    ['five Tamil words', { ta: 5 }, 'ta'],
    ['four are too few', { ta: 4 }, undefined],
    ['one English word in seven', { ta: 6, en: 1 }, 'ta'],
    ['two English words in seven', { ta: 5, en: 2 }, 'ta'],
    ['three Tamil words in seven', { ta: 3, en: 4 }, 'ta'],
    ['two in seven', { ta: 2, en: 5 }, undefined],
    ['three in seven, not sure enough', { ta: 3, en: 4, confidence: 0.89 }, undefined],
    ['the model not sure enough', { ta: 6, confidence: 0.89 }, undefined],
    ['just sure enough', { ta: 6, confidence: 0.9 }, 'ta'],
    ['tagged Tamil but mostly in Latin letters', { ta: 6, latin: 4 }, undefined],
    ['begun over the agent', { ta: 7, agentAudible: true }, undefined],
    ['English', { ta: 0, en: 5 }, undefined],
  ])('%s', (_name, said, language) => {
    const t = live();
    // The English model heard something of it, so only the first rule counts.
    t.decider.english({ type: 'partial', turnIndex: 0, text: LATIN.slice(0, 3).join(' ') });
    expect(t.end(said)).toBe(language);
  });

  /** The owner's sentence: 9 words, 2 of them in Latin letters, all tagged Tamil. */
  const UNHEARD: Said = { ta: 9, latin: 2, confidence: 0.89 };
  it.each<[string, Said, number, string | undefined]>([
    ['nothing of it', UNHEARD, 0, 'ta'],
    ['one word', UNHEARD, 1, 'ta'],
    ['two of nine', UNHEARD, 2, undefined],
    ['nothing, just sure enough', { ...UNHEARD, confidence: 0.8 }, 0, 'ta'],
    ['nothing, not sure enough', { ...UNHEARD, confidence: 0.79 }, 0, undefined],
    ['nothing, over the agent', { ...UNHEARD, agentAudible: true }, 0, undefined],
    ['nothing, 6 of 10 in its letters', { ta: 10, latin: 4, confidence: 0.85 }, 0, 'ta'],
    ['nothing, 5 of 9', { ...UNHEARD, latin: 4 }, 0, undefined],
    ['nothing, one word tagged English', { ta: 8, en: 1, confidence: 0.89 }, 0, undefined],
    ['nothing, four words', { ta: 4, confidence: 0.89 }, 0, undefined],
  ])('the English model heard %s', (_name, said, english, language) => {
    const t = live();
    t.decider.english({ type: 'speech_started', turnIndex: 0 });
    if (english > 0)
      t.decider.english({
        ...{ type: 'partial', turnIndex: 0 },
        text: LATIN.slice(0, english).join(' '),
      });
    t.decider.english({ type: 'speech_discarded', turnIndex: 0 });
    expect(t.end(said)).toBe(language);
  });

  it('looking at the English words early leaves the later judgement as it was', () => {
    const judged = (look: boolean) => {
      const decider = new LanguageDecider(() => 0);
      decider.english({ type: 'partial', turnIndex: 0, text: 'part of it' });
      const words = [...TAMIL.slice(0, 7), 'part', 'part'].join(' ');
      const turn = decider.detector(
        {
          ...{ type: 'turn_ended', turnIndex: 0, text: words, confidence: summary(0.89) },
          languages: { codes: ['ta'], words: 9, byCode: { ta: 9 } },
        },
        () => false,
      )!;
      if (look) decider.takeoverNow(turn, words);
      return decider.judge(turn);
    };
    expect(judged(true)).toEqual(judged(false));
    expect(judged(true).englishWords).toBe(3);
  });

  it.each<[string, Said[], string | undefined]>([
    ['three and three words', [{ ta: 3 }, { ta: 3 }], 'ta'],
    ['as a real caller spoke, after English', [{ ta: 0, en: 5 }, { ta: 4 }, { ta: 3 }], 'ta'],
    ['two and two are not a sentence', [{ ta: 2 }, { ta: 2 }], undefined],
    ['three times two are', [{ ta: 2 }, { ta: 2 }, { ta: 2 }], 'ta'],
    ['one word between them', [{ ta: 3 }, { ta: 0, en: 1 }, { ta: 3 }], 'ta'],
    [
      'single words never add up',
      [{ ta: 1 }, { ta: 1 }, { ta: 1 }, { ta: 1 }, { ta: 1 }],
      undefined,
    ],
    ['English between them', [{ ta: 3 }, { ta: 0, en: 3 }, { ta: 3 }], undefined],
    ['an English word in one of four', [{ ta: 3 }, { ta: 3, en: 1 }], 'ta'],
    ['an English word in one of three', [{ ta: 3 }, { ta: 2, en: 1 }], undefined],
    ['the model not sure of one', [{ ta: 3 }, { ta: 3, confidence: 0.84 }], undefined],
    ['one over the agent', [{ ta: 3, agentAudible: true }, { ta: 4 }], undefined],
    ['one in Latin letters', [{ ta: 3 }, { ta: 3, latin: 1 }], undefined],
  ])('short turns in a row: %s', (_name, turns, language) => {
    const t = live();
    expect(turns.map((said) => t.end(said)).at(-1)).toBe(language);
  });

  it('an English sentence over the agent, or half a minute, starts the count again', () => {
    const t = live();
    t.end({ ta: 3 });
    t.end({ ta: 0, en: 6, agentAudible: true });
    expect(t.end({ ta: 3 })).toBeUndefined();
    t.now.ms += 30_000;
    expect(t.end({ ta: 3 })).toBe('ta');
    const slow = live();
    slow.end({ ta: 3 });
    slow.now.ms += 30_001;
    expect(slow.end({ ta: 3 })).toBeUndefined();
    expect(slow.end({ ta: 3 })).toBe('ta');
  });

  it('after one short Tamil turn, the next holds the English one from its second word', () => {
    const t = live();
    t.end({ ta: 3 });
    expect(t.partial({ ta: 1 })).toBe(false);
    expect(t.partial({ ta: 2 })).toBe(true);
  });

  it('asks for 90% once an English sentence was heard, by the turn after it', () => {
    const t = live();
    expect(t.end({ ta: 0, en: 5 })).toBeUndefined();
    // The English model heard most of it, and nobody knows how well: no sentence of both languages.
    t.decider.english({ type: 'partial', turnIndex: 1, text: LATIN.join(' ') });
    expect(t.end({ ta: 6, en: 1 })).toBeUndefined();
    t.now.ms += 1_000;
    expect(t.end({ ta: 7 })).toBe('ta');
    const short = live();
    short.end({ ta: 0, en: 4 });
    expect(short.end({ ta: 6, en: 1 })).toBe('ta');
    // The agent's own English over the speaker is not the caller's.
    const echo = live();
    echo.end({ ta: 0, en: 6, agentAudible: true });
    expect(echo.end({ ta: 6, en: 1 })).toBe('ta');
  });

  it('an unfinished turn sounds Tamil from two words, and no longer once it does not', () => {
    expect(live().partial({ ta: 1 })).toBe(false);
    expect(live().partial({ ta: 2 })).toBe(true);
    expect(live().partial({ ta: 2, en: 4 })).toBe(true);
    expect(live().partial({ ta: 1, en: 4 })).toBe(false);
    expect(live().partial({ ta: 5, latin: 4 })).toBe(false);
    expect(live().partial({ ta: 5, agentAudible: true })).toBe(false);
    const t = live();
    t.partial({ ta: 5 });
    t.end({ ta: 5 });
    expect(t.decider.liveSoFar()).toBe(false);
  });

  it('a turn without tags or confidence never switches', () => {
    const decider = new LanguageDecider(() => 0);
    decider.detector({ type: 'speech_started', turnIndex: 0 }, () => false);
    const said = TAMIL.join(' ');
    const turn = decider.detector({ type: 'turn_ended', turnIndex: 0, text: said }, () => false);
    expect(decider.takeoverNow(turn!, said)).toBeUndefined();
  });

  it('counts words by script, not punctuation', () => {
    expect(scriptShare('ஹலோ, நான் பேசுறது கேக்குதா?', 'ta')).toBe(1);
    expect(scriptShare('ஹலோ - world', 'ta')).toBe(0.5);
    expect(scriptShare('', 'ta')).toBe(0);
  });
});

describe('asking for English', () => {
  it.each([
    'speak English',
    'Speak in English.',
    'SWITCH TO ENGLISH!',
    'English, please.',
    'in English please',
    'Please speak in English',
    'Wrong language.',
    // English in Tamil letters, as the many-language model may write it.
    'ஸ்பீக் இங்கிலீஷ்',
    'ஸ்பிக் இங்கிலிஷ்.',
    'ஸ்பீக் இன் இங்கிலீஷ்',
    'ஸ்விட்ச் டு இங்கிலீஷ்',
    'இங்கிலீஷ் ப்ளீஸ்',
    'Speak இங்கிலீஷ்',
    // Asked in Tamil.
    'இங்கிலீஷ்ல பேசுங்க',
    'இங்கிலீஷில் பேசு',
    'ஆங்கிலத்தில் பேசுங்கள்',
    // In a sentence.
    'can you please speak English',
    'Can we switch back to English now?',
    'I want to speak in English, can you hear me?',
    'Okay, now talk to me in English.',
    'back to English',
    'can you speak only in English',
    'change the language to English',
    'can we continue in English',
    'Shall we speak in English?',
    'can I speak in English please',
    'No, let’s go back to English.',
    'என்கிட்ட இங்கிலீஷ்ல பேசுங்க',
  ])('%s', (said) => expect(asksForEnglish(said)).toBe(true));

  it.each([
    '',
    'English',
    'in English',
    "don't speak English",
    'do not speak English',
    'I speak English',
    'speak English to my brother tomorrow',
    'wrong language model',
    'speak Englishman',
    'they speak in English there',
    'please do not switch to English',
    'what is the English word for this',
    'send the mail in English',
    'speak English சரி',
    'write the reply in English',
    'can you speak English and Tamil',
    'can you reply in English and send it to Ravi',
    'tell Ravi to reply in English',
    'இந்த mailக்கு reply in English பண்ணு',
    'ask him to speak in English',
    'can you speak in English to my brother',
    'answer English questions for my son',
    'I went back to English medium school',
    'my daughter can speak English very well',
    'அவன்கிட்ட இங்கிலீஷ்ல பேசு',
    'இங்கிலீஷ்',
    'ஆங்கிலம்',
    'தமிழ்ல பேசுங்க',
    'இங்கிலீஷ் படம் பாரு',
    'எனக்கு இங்கிலீஷ்ல பேச வராது',
  ])('not: %s', (said) => expect(asksForEnglish(said)).toBe(false));
});

describe('asking for Tamil', () => {
  it.each([
    'Can we switch back to Tamil?',
    'Speak in Tamil.',
    'Tamil, please.',
    'okay, let’s go back to Tamizh',
    'I want to talk in Thamizh now',
    'Okay. Let’s speak in Tamil.',
    'Speak Tamil, please.',
    'No, talk to me in Tamil.',
    'Well, actually, can you speak Tamil now? Thanks.',
    'Actually can we switch to Tamil?',
    'Speak Tamil. Speak Tamil!',
  ])('%s', (said) => expect(asksForLanguage(said, ['ta', 'hi'])).toBe('ta'));

  it.each([
    '',
    'Okay, thanks.',
    'I can read, write, and speak Tamil.',
    'At home we, like, speak Tamil.',
    'He asked me, can you speak Tamil?',
    'Translate this email, in Tamil please.',
    'Should I speak Tamil?',
    'Okay, should I switch to Tamil?',
    'The weather is fine. Switch to Tamil.',
    'they speak Tamil',
    'I speak Tamil',
    'write it in Tamil',
    'Tamil',
    'reply in Tamil and send it to Ravi',
    'please do not switch to Tamil',
    'speak Tamil to my mother tomorrow',
    'wrong language',
    'Speak English.',
  ])('not: %s', (said) => expect(asksForLanguage(said, ['ta', 'hi'])).toBeUndefined());

  it('is not asking for English', () => {
    expect(asksForEnglish('Switch to Tamil.')).toBe(false);
  });
});

it('knows its own letters, and no others', () => {
  expect(writtenIn('Meeting சரி', 'ta')).toBe(true);
  expect(writtenIn('Meeting ok, नमस्ते', 'ta')).toBe(false);
  expect(writtenIn('नमस्ते', 'hi')).toBe(true);
  expect(writtenIn('¿Qué tal?', 'es')).toBe(false);
});

describe('the turns after a switch (ADR-069)', () => {
  type Said = [byCode: Record<string, number>, confidence?: number, own?: boolean];
  const EN: Said = [{ en: 6 }];
  const run = (turns: Said[]) => {
    const watch = new SwitchWatch('ta');
    const results = turns.map(([byCode, confidence = 0.95, own = false], turnIndex) => {
      const words = Object.values(byCode).reduce((a, b) => a + b, 0);
      return watch.turn(
        {
          type: 'turn_ended',
          turnIndex,
          text: text(words),
          confidence: summary(confidence),
          languages: { codes: Object.keys(byCode), words, byCode },
        },
        () => own,
      );
    });
    return { watch, last: results.at(-1), early: results.slice(0, -1).some((r) => r) };
  };

  it.each<[string, Said[], boolean]>([
    ['two English turns', [EN, EN], true],
    ['one', [EN], false],
    ['9 of 10 words', [EN, [{ en: 9, ta: 1 }]], true],
    ['8 of 10 words', [EN, [{ en: 8, ta: 2 }]], false],
    ['short English turns do not count', [EN, [{ en: 4 }], [{ en: 4 }]], false],
    ['and do not break the run', [EN, [{ en: 1 }], EN], true],
    ['one Tamil word between does not', [EN, [{ ta: 1 }], EN], true],
    ['nor a short mixed turn', [EN, [{ ta: 1, en: 2 }], EN], true],
    ['a short Tamil turn breaks it', [EN, [{ ta: 3 }, 0.5], EN], false],
    ['a long turn in another language breaks it', [EN, [{ es: 6 }], EN], false],
    ['after clear Tamil too', [[{ ta: 6 }], [{ ta: 5 }], EN, EN], true],
    ['clear Tamil starts the count again', [EN, [{ ta: 2 }], EN], false],
    ['the agent’s own English does not count', [EN, [{ en: 6 }, 0.95, true]], false],
    ['nor does its own Tamil break the run', [EN, [{ ta: 4 }, 0.95, true], EN], true],
  ])('%s', (_name, turns, undone) => {
    const { last, early } = run(turns);
    expect(early).toBe(false);
    expect(last).toBe(undone ? 'english' : undefined);
  });

  it('the same end twice is one turn; no tags count for nothing', () => {
    const watch = new SwitchWatch('ta');
    const turn = (turnIndex: number, languages?: object) =>
      watch.turn(
        {
          type: 'turn_ended',
          turnIndex,
          text: 'please check the weather for me',
          ...(languages && { languages: { codes: ['en'], words: 6, byCode: { en: 6 } } }),
        },
        () => false,
      );
    expect([turn(0, {}), turn(0, {}), turn(1), turn(2)]).toEqual(Array(4).fill(undefined));
    expect(turn(3, {})).toBe('english');
  });

  /** What the English model heard: `[words, heard as English, words of the other model]`. */
  type Beside = [words: number, heard: boolean, many: number];
  it.each<[string, Beside[], 'english' | undefined]>([
    [
      'two turns',
      [
        [4, true, 4],
        [4, true, 4],
      ],
      'english',
    ],
    ['one', [[6, true, 6]], undefined],
    [
      'three words do not count',
      [
        [4, true, 4],
        [3, true, 3],
      ],
      undefined,
    ],
    [
      'nor break the count',
      [
        [4, true, 4],
        [3, true, 3],
        [4, true, 4],
      ],
      'english',
    ],
    [
      'a longer turn not heard does',
      [
        [4, true, 4],
        [1, false, 3],
        [4, true, 4],
      ],
      undefined,
    ],
    [
      'a shorter one does not',
      [
        [4, true, 4],
        [1, false, 2],
        [4, true, 4],
      ],
      'english',
    ],
  ])('heard by the English model, tagged Tamil: %s', (_name, turns, expected) => {
    const watch = new SwitchWatch('ta');
    const results = turns.map(([words, heard, many], turnIndex) =>
      watch.turn(
        {
          type: 'turn_ended',
          turnIndex,
          text: text(many),
          confidence: summary(0.95),
          languages: { codes: ['ta'], words: many, byCode: { ta: many } },
        },
        () => false,
        { words, mean: 1, min: 1, heard, asked: false, ownVoice: false },
      ),
    );
    expect(results.at(-1)).toBe(expected);
    expect(watch.heardBy).toBe(expected ?? 'many');
  });

  it.each<[words: number, heard: boolean, expected: 'long' | undefined]>([
    [9, true, undefined],
    [10, true, 'long'],
    [17, true, 'long'],
    [12, false, undefined],
  ])('one turn of %i English words, heard as English %s: %s', (words, heard, expected) => {
    const watch = new SwitchWatch('ta');
    const event = { type: 'turn_ended', turnIndex: 0, text: text(words) } as const;
    const witness = { words, mean: 1, min: 1, heard, asked: false, ownVoice: false };
    expect(watch.turn(event, () => false, witness)).toBe(expected);
    const own = new SwitchWatch('ta');
    expect(own.turn(event, () => false, { ...witness, ownVoice: true })).toBeUndefined();
  });

  it('asked for by voice, also once settled, but never in the agent’s own voice', () => {
    const { watch } = run([[{ ta: 5 }]]);
    const ask = (turnIndex: number, own: boolean) =>
      watch.turn({ type: 'turn_ended', turnIndex, text: 'Speak English.' }, () => own);
    expect(ask(1, true)).toBeUndefined();
    expect(ask(2, false)).toBe('asked');
  });
});

/** Turns as Deepgram wrote them from synthetic voices (2027-01-02). */
describe('English mixed into another language, and English with an accent', () => {
  type Heard = [text: string, byCode: Record<string, number>, confidence: number];
  function decide(
    [text, byCode, confidence]: Heard,
    english?: { words: number; mean: number },
    languages: readonly SwitchLanguage[] = ['ta', 'hi', 'ru'],
  ) {
    const decider = new LanguageDecider(() => 0, true, languages);
    decider.english({ type: 'speech_started', turnIndex: 0 });
    if (english !== undefined)
      decider.english({
        ...{ type: 'partial', turnIndex: 0 },
        text: Array.from({ length: english.words }, () => 'word').join(' '),
        wordConfidences: Array.from({ length: english.words }, () => english.mean),
      });
    const words = Object.values(byCode).reduce((sum, count) => sum + count, 0);
    const turn = decider.detector(
      {
        ...{ type: 'turn_ended', turnIndex: 0, text, confidence: summary(confidence) },
        languages: { codes: Object.keys(byCode), words, byCode },
      },
      () => false,
    )!;
    return decider.takeoverNow(turn, text)?.language;
  }
  const FLIGHT_HI: Heard = [
    'I want to book a flight, लेकिन price बहुत ज़्यादा है.',
    { en: 6, tl: 1, hi: 4 },
    1,
  ];
  const DRAFT_TA: Heard = ['எனக்கு ஒரு இமெயில் டிராஃப்ட் பண்ணு ப்ளீஸ்.', { kn: 1, ta: 5 }, 0.99];

  it.each<[string, Heard, { words: number; mean: number }, string | undefined]>([
    [
      'Tamil after English',
      [
        'I want to book a flight, ஆனா price ரொம்ப அதிகமா இருக்கு.',
        { en: 6, tl: 1, hi: 1, ta: 3 },
        1,
      ],
      { words: 9, mean: 0.9 },
      'ta',
    ],
    ['Tamil with English in Tamil letters', DRAFT_TA, { words: 7, mean: 0.92 }, 'ta'],
    ['Hindi after English', FLIGHT_HI, { words: 11, mean: 0.87 }, 'hi'],
    [
      'Hindi tagged as Marathi',
      ['सर्वर का स्टेटस चेक करो और रिपोर्ट भेजो.', { mr: 5, hi: 3 }, 0.99],
      { words: 5, mean: 0.91 },
      'hi',
    ],
    [
      'Hindi whose English came in Tamil letters',
      ['சென்ட் ரிப்போர்ட்டு மார் மேனேஜர், और फिर मुझे बता देना.', { ta: 4, hi: 5 }, 0.98],
      { words: 12, mean: 0.88 },
      'hi',
    ],
    [
      'Russian',
      ['Какая завтра будет погода в Москве?', { ru: 6 }, 1],
      { words: 7, mean: 0.82 },
      'ru',
    ],
    [
      'accented English in Hindi letters',
      ['प्लीज ओपन द फाइल अँड रीड द फर्स्ट पेज तुम्ही', { mr: 6, hi: 4 }, 0.99],
      { words: 11, mean: 1 },
      undefined,
    ],
    [
      'accented English, half in Tamil letters',
      ['Turn on the lights இந்த லிவிங் ரூம்.', { en: 3, ta: 4 }, 0.95],
      { words: 8, mean: 1 },
      undefined,
    ],
    [
      'accented English, whole in Tamil letters',
      ['ப்ளீஸ் ஓப்பன் த ஃபைல் அண்ட் ரீட் இட்', { ta: 7 }, 0.99],
      { words: 7, mean: 0.99 },
      undefined,
    ],
    [
      'four Tamil words, the English model lost',
      ['நாளைக்கு சென்னையில மழை வருமா?', { ta: 4 }, 0.99],
      { words: 2, mean: 0.56 },
      'ta',
    ],
    [
      'four Tamil words, the English model as good as silent',
      ['ரிப்போர்ட் ரெடி ஆயிடுச்சா? சொல்லு.', { ta: 4 }, 1],
      { words: 1, mean: 1 },
      'ta',
    ],
    [
      'four Tamil words, nothing from the English model to go by',
      ['நாளைக்கு சென்னையில மழை வருமா?', { ta: 4 }, 0.99],
      { words: 0, mean: 0 },
      undefined,
    ],
    [
      'four English words in Tamil letters',
      ['கால் மை மதர் நாவ்.', { ta: 4 }, 1],
      { words: 4, mean: 1 },
      undefined,
    ],
    [
      'four words, one of them English',
      ['நாளைக்கு meeting எப்போ இருக்கு?', { en: 1, ta: 3 }, 1],
      { words: 2, mean: 0.6 },
      undefined,
    ],
    [
      'four Tamil words it is less sure of',
      ['அந்த மேல படிச்சு சொல்லு.', { ta: 4 }, 0.9],
      { words: 1, mean: 0.15 },
      undefined,
    ],
    [
      'English whose last words the English model has not sent yet',
      ['Open the கேமரா செட்டிங்ஸ் பிளீஸ்', { en: 2, ta: 3 }, 0.95],
      { words: 3, mean: 0.99 },
      undefined,
    ],
    [
      'English with one word it was unsure of',
      ['Call Ravi about the சர்வர் பேக்கப் பைல்', { en: 4, ta: 3 }, 0.95],
      { words: 7, mean: 0.94 },
      undefined,
    ],
    [
      'Marathi alone',
      ['सर्वर चा स्टेटस तपासा आणि अहवाल पाठवा', { mr: 7 }, 1],
      { words: 0, mean: 0 },
      undefined,
    ],
  ])('%s', (_name, heard, english, language) => {
    expect(decide(heard, english.words === 0 ? undefined : english)).toBe(language);
  });

  it('Tamil right after English in one turn of the English model: only its own words count', () => {
    let now = 0;
    const decider = new LanguageDecider(() => now);
    const say = (words: number[], turnIndex = 0) =>
      decider.english({
        ...{ type: 'partial', turnIndex, text: words.map(() => 'word').join(' ') },
        wordConfidences: words,
      });
    const sure = Array.from({ length: 15 }, () => 0.995);
    say(sure);
    now = 10_000;
    decider.detector({ type: 'speech_started', turnIndex: 1 }, () => false);
    now = 12_000;
    say([...sure, 0.8, 0.8, 0.8, 0.8]);
    const text = 'நாளைக்கு சென்னையில் மழை பெய்யுமா சொல்லு';
    const turn = decider.detector(
      {
        ...{ type: 'turn_ended', turnIndex: 1, text, confidence: summary(0.96) },
        languages: { codes: ['ta'], words: 5, byCode: { ta: 5 } },
      },
      () => false,
    )!;
    expect(decider.takeoverNow(turn, text)?.language).toBe('ta');
  });

  it('English the model is sure of never waits for a few words in other letters', () => {
    const decider = new LanguageDecider(() => 0);
    const soFar = (text: string, byCode: Record<string, number>, words: number) =>
      decider.detector(
        {
          ...{ type: 'partial', turnIndex: 0, text },
          languages: { codes: Object.keys(byCode), words, byCode },
        },
        () => false,
      );
    const ends = (mean: number, text = 'turn on the lights in the room') =>
      decider.liveSoFar({
        ...{ type: 'turn_ended', turnIndex: 0, text },
        confidence: summary(mean),
      });
    soFar('Turn on the லைட்ஸ் இன் living', { en: 4, ta: 2 }, 6);
    expect(ends(0.99)).toBe(false);
    expect(ends(0.8)).toBe(true);
    expect(ends(0.99, 'turn on')).toBe(true);
    soFar('எனக்கு நாளைக்கு சென்னையில் மழை', { ta: 4 }, 4);
    expect(ends(0.99)).toBe(true);
  });

  it('only into a language the server switches to', () => {
    expect(decide(FLIGHT_HI, { words: 11, mean: 0.87 }, ['ta'])).toBeUndefined();
    expect(decide(DRAFT_TA, { words: 7, mean: 0.92 }, [])).toBeUndefined();
  });

  it('a turn that was English starts the count of short turns again', () => {
    const decider = new LanguageDecider(() => 0);
    const end = (turnIndex: number, text: string, words: number) => {
      const turn = decider.detector(
        {
          ...{ type: 'turn_ended', turnIndex, text, confidence: summary(0.95) },
          languages: { codes: ['ta'], words, byCode: { ta: words } },
        },
        () => false,
      )!;
      return decider.takeoverNow(turn, text);
    };
    expect(end(0, 'எனக்கு நாளைக்கு மழை', 3)).toBeUndefined();
    decider.english({
      ...{ type: 'partial', turnIndex: 0, text: 'open the file' },
      wordConfidences: [1, 1, 1],
    });
    expect(end(1, 'ஓப்பன் த ஃபைல்', 3)).toBeUndefined();
  });

  it.each([
    'अंग्रेज़ी में बात करो',
    'इंग्लिश में बोलिए',
    'Говори по-английски, пожалуйста.',
    'давай на английском',
  ])('asks for English: %s', (said) => expect(asksForEnglish(said)).toBe(true));
  it.each([
    'अंग्रेज़ी में ईमेल लिखो',
    'он говорит по-английски',
    'переведи на английский',
    'मुझे अंग्रेज़ी नहीं आती',
  ])('does not: %s', (said) => expect(asksForEnglish(said)).toBe(false));
  it('asks for Hindi or Russian', () => {
    expect(asksForLanguage('Can we switch to Hindi?', ['ta', 'hi'])).toBe('hi');
    expect(asksForLanguage('Speak Russian, please.', ['ta', 'hi', 'ru'])).toBe('ru');
    expect(asksForLanguage('Speak Russian, please.', ['ta'])).toBeUndefined();
  });
  it('knows which languages an English voice cannot read', () => {
    expect(['ta', 'hi', 'ru', 'ja'].filter((code) => englishVoiceReads(code as 'ta'))).toEqual([]);
    expect(englishVoiceReads('es')).toBe(true);
  });
});
