import { describe, expect, it } from 'vitest';

import { agentEventSchema } from './agent';
import {
  choiceAnswerSchema,
  choiceAnswerText,
  choiceQuestionText,
  choiceTakes,
  MAX_CHOICE_TYPED_CHARS,
  typedChoiceAnswer,
  type ChoiceQuestion,
} from './choices';
import { nativeClientMessageSchema } from './native-protocol';
import { MAX_USER_MESSAGE_CHARS } from './threads';

const city: ChoiceQuestion = {
  question: 'Which city?',
  options: [
    { id: 'c1', label: 'New  York' },
    { id: 'c2', label: 'Pune' },
    { id: 'c3', label: 'Paris' },
  ],
};
const event = (fields: object = {}) =>
  agentEventSchema.safeParse({
    type: 'choice.required',
    event_id: 'e',
    turn_id: 't',
    choice_id: 'q',
    question: city.question,
    options: city.options,
    ...fields,
  });
const options = (count: number, label = (n: number) => `Option ${n}`) =>
  Array.from({ length: count }, (_, n) => ({ id: `o${n}`, label: label(n) }));

describe('choice.required', () => {
  it('takes 2 to 10 distinct one-line labels', () => {
    expect(event().success).toBe(true);
    expect(event({ options: options(10) }).success).toBe(true);
    for (const bad of [
      { options: options(1) },
      { options: options(11) },
      { options: options(2, () => 'same') },
      { options: options(2, (n) => `two\nlines ${n}`) },
      { options: options(2, (n) => '😀'.repeat(41) + n) },
      { options: [...options(2), { id: 'o0', label: 'again' }] },
      { options: [{ id: 'Bad id', label: 'a' }, ...options(2)] },
      { question: ' ' },
      { question: 'x'.repeat(501) },
    ])
      expect(event(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('a wait out of range counts as absent', () => {
    for (const [given, kept] of [
      [10, 10],
      [1800, 1800],
      [9, undefined],
      [3600, undefined],
      ['soon', undefined],
    ])
      expect(event({ expires_in_s: given }).data).toMatchObject({ expires_in_s: kept });
  });
});

describe('an answer', () => {
  it('is options or own words, never both or neither', () => {
    expect(choiceAnswerSchema.safeParse({ option_ids: ['c1'] }).success).toBe(true);
    expect(choiceAnswerSchema.parse({ option_ids: [], other: ' Goa ' }).other).toBe('Goa');
    for (const bad of [
      { option_ids: [] },
      { option_ids: ['c1'], other: 'Goa' },
      { option_ids: ['c1', 'c1'] },
      { option_ids: [], other: ' ' },
      { option_ids: [], other: 'x'.repeat(4001) },
      { option_ids: ['c1'], more: 1 },
    ])
      expect(choiceAnswerSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(
      nativeClientMessageSchema.safeParse({
        type: 'choice.answer',
        turn_id: 't',
        choice_id: 'q',
        option_ids: ['c1'],
      }).success,
    ).toBe(true);
  });

  it('must be one the question takes', () => {
    expect(choiceTakes(city, { option_ids: ['c1'] })).toBe(true);
    expect(choiceTakes(city, { option_ids: ['c9'] })).toBe(false);
    expect(choiceTakes(city, { option_ids: ['c1', 'c2'] })).toBe(false);
    expect(choiceTakes({ ...city, multiple: true }, { option_ids: ['c1', 'c2'] })).toBe(true);
    expect(choiceTakes(city, { option_ids: [], other: 'Goa' })).toBe(false);
    expect(choiceTakes({ ...city, other: true }, { option_ids: [], other: 'Goa' })).toBe(true);
  });

  it('reads as text', () => {
    expect(choiceQuestionText(city)).toBe('Which city?\n\n1. New  York\n2. Pune\n3. Paris');
    expect(choiceAnswerText(city, { option_ids: ['c3', 'c2'] })).toBe('Pune, Paris');
    expect(choiceAnswerText(city, { option_ids: [], other: 'Goa' })).toBe('Goa');
  });
});

describe('a typed answer', () => {
  it('may be as long as a message', () => {
    expect(MAX_CHOICE_TYPED_CHARS).toBe(MAX_USER_MESSAGE_CHARS);
  });

  const several = { ...city, multiple: true };
  const free = { ...city, other: true };
  it.each<[ChoiceQuestion, string, unknown]>([
    [city, ' new york ', { option_ids: ['c1'] }],
    [city, '2.', { option_ids: ['c2'] }],
    [city, '#3', { option_ids: ['c3'] }],
    [city, '4', undefined],
    [city, '0', undefined],
    [city, '1 2', undefined],
    [city, 'neither', undefined],
    [free, 'neither', { option_ids: [], other: 'neither' }],
    [free, 'x'.repeat(4000), { option_ids: [], other: 'x'.repeat(4000) }],
    [free, 'x'.repeat(4001), undefined],
    [several, '1, paris', { option_ids: ['c1', 'c3'] }],
    [several, '3 1 3', { option_ids: ['c3', 'c1'] }],
    [several, 'pune, goa', undefined],
    [{ ...several, other: true }, 'pune, goa', { option_ids: [], other: 'pune, goa' }],
  ])('%j "%s"', (question, text, expected) => {
    expect(typedChoiceAnswer(question, text)).toEqual(expected);
  });

  it('a number is a label when labels are numbers', () => {
    const count = {
      question: 'How many?',
      options: [
        { id: 'a', label: '2' },
        { id: 'b', label: '1' },
      ],
      other: true,
    };
    expect(typedChoiceAnswer(count, '1')).toEqual({ option_ids: ['b'] });
    expect(typedChoiceAnswer(count, '3')).toEqual({ option_ids: [], other: '3' });
  });
});
