import { describe, expect, it } from 'vitest';

import { EnglishEar, wordsOf, type EnglishHeard } from './english-ear';
import { heardAsEnglish } from './language-decider';
import type { SttEvent } from './types';

function setup() {
  let now = 0;
  const ear = new EnglishEar(() => now);
  const says = (type: 'partial' | 'turn_ended', turnIndex: number, text: string, sure = 0.99) =>
    ear.hears({
      type,
      turnIndex,
      text,
      wordConfidences: text.split(' ').map((word) => (word.startsWith('x') ? 0.4 : sure)),
    });
  return { ear, says, wait: (ms: number) => (now += ms) };
}

describe('the English model’s words over one turn of the other (ADR-069)', () => {
  it('leaves out what its open turn had before, and what it heard with the last turn', () => {
    const { ear, says, wait } = setup();
    says('partial', 0, 'x1 x2 x3');
    wait(2_000);
    ear.begin();
    says('partial', 0, 'x1 x2 x3 please check');
    expect(ear.heard()).toMatchObject({ text: 'please check', words: 2, min: 0.99, lowWords: 0 });
    ear.end();
    wait(200);
    says('partial', 0, 'x1 x2 x3 please check it'); // a little behind
    wait(600);
    ear.begin();
    expect(ear.heard()).toBeUndefined();
    says('partial', 0, 'x1 x2 x3 please check it and wait');
    expect(ear.heard()?.text).toBe('and wait');
  });

  it('counts first words it heard just before the other model began', () => {
    const { ear, says, wait } = setup();
    says('partial', 0, 'x1');
    wait(3_000);
    says('partial', 0, 'x1 please');
    wait(200);
    ear.begin();
    says('partial', 0, 'x1 please check');
    expect(ear.heard()?.text).toBe('please check');
  });

  it('keeps the first words when it corrects a word heard in the Tamil before', () => {
    const { ear, says, wait } = setup();
    says('partial', 0, 'x1');
    ear.begin();
    ear.end();
    wait(2_000);
    says('partial', 0, 'The');
    wait(240);
    says('partial', 0, 'Can you');
    ear.begin();
    says('partial', 0, 'Can you check the weather');
    expect(ear.heard()?.text).toBe('Can you check the weather');
  });

  it('keeps the first words of a sentence said right after the last one', () => {
    const { ear, says, wait } = setup();
    ear.begin();
    says('partial', 0, 'check the time');
    ear.end();
    wait(300);
    says('partial', 0, 'check the time I want');
    wait(50);
    ear.begin();
    says('partial', 0, 'check the time I want to know more');
    expect(ear.heard()?.text).toBe('I want to know more');
  });

  it('joins turns that ended meanwhile, and splits one over two turns', () => {
    const { ear, says, wait } = setup();
    ear.begin();
    says('turn_ended', 0, 'yes please.');
    says('turn_ended', 0, 'yes please. again'); // its end was final
    says('partial', 1, 'check the time');
    expect(ear.heard()).toMatchObject({ text: 'yes please. check the time', words: 5 });
    ear.end();
    wait(2_000);
    ear.begin();
    says('turn_ended', 1, 'check the time and the weather');
    expect(ear.heard()?.text).toBe('and the weather');
  });

  it('says nothing between turns, or when words and confidences do not line up', () => {
    const { ear, says } = setup();
    says('partial', 0, 'hello there');
    expect(ear.heard()).toBeUndefined();
    ear.begin();
    expect(ear.heard()?.words).toBe(2);
    const odd: SttEvent = { type: 'partial', turnIndex: 0, text: 'hello there you' };
    ear.hears({ ...odd, wordConfidences: [1, 1] });
    expect(ear.heard()).toBeUndefined();
    ear.hears(odd);
    expect(ear.heard()).toBeUndefined();
    says('partial', 0, 'hello there you');
    expect(ear.heard()?.words).toBe(3);
    ear.hears({ type: 'speech_discarded', turnIndex: 0 });
    expect(ear.heard()).toBeUndefined();
  });

  it('bare punctuation is no word', () => {
    const { ear, says } = setup();
    ear.begin();
    says('partial', 0, 'well -- yes');
    expect(ear.heard()).toMatchObject({ text: 'well -- yes', words: 2 });
  });

  it('knows its open turn and the next index, and keeps few turns', () => {
    const { ear, says } = setup();
    expect([ear.open, ear.nextIndex]).toEqual([undefined, 0]);
    ear.begin();
    for (let i = 0; i < 100; i += 1) says('turn_ended', i, `word${i}`);
    expect(ear.heard()?.words).toBe(16);
    ear.hears({ type: 'speech_started', turnIndex: 100 });
    expect([ear.open, ear.nextIndex]).toEqual([{ index: 100, before: [] }, 101]);
  });
});

describe('words heard before, after a correction', () => {
  it.each<[string, string, string, number]>([
    ['nothing before', '', 'can you', 0],
    ['the same words', 'in general', 'in general can you', 2],
    ['other marks and capitals', 'Check the time', 'check the time, and', 3],
    ['one word corrected inside', 'check the thyme now', 'check the time now please', 4],
    ['the last word corrected', 'what is my next meal', 'what is my next meeting', 5],
    ['a correction in place of the last word, and more', 'a b', 'a c d', 2],
    ['nothing left but the first', 'a b c', 'a', 1],
    ['a word taken back', 'in general', 'in', 1],
    ['nothing left of them', 'the', 'can you check', 0],
    ['nothing left of several', 'in general', 'can you check', 0],
    ['no words now', 'in general', '', 0],
  ])('%s', (_name, before, words, expected) => {
    expect(wordsOf(before.split(' ').filter(Boolean), words.split(' ').filter(Boolean))).toBe(
      expected,
    );
  });
});

describe('heard as English', () => {
  const heard = (words: number, mean: number): EnglishHeard => ({
    ...{ text: '', min: mean, lowWords: 0 },
    ...{ words, mean },
  });

  it.each<[string, number, EnglishHeard, boolean]>([
    ['English', 6, heard(6, 0.97), true],
    ['its lowest', 10, heard(8, 0.95), true],
    ['words the other joined', 6, heard(8, 0.99), true],
    ['too few words', 2, heard(2, 1), false],
    ['Tamil at its surest', 6, heard(6, 0.84), false],
    ['a sentence of both, as measured', 9, heard(7, 0.96), false],
    ['many more words than the other heard', 3, heard(6, 1), false],
    ['no words of the other', 0, heard(3, 1), false],
  ])('%s', (_name, many, english, expected) => {
    expect(heardAsEnglish(many, english)).toBe(expected);
  });
});
