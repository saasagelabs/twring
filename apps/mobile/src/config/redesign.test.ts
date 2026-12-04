import { expect, it } from 'vitest';

import { parseRedesign } from './redesign';

it('is on only for 1 or true', () => {
  expect(parseRedesign('1')).toBe(true);
  expect(parseRedesign('true')).toBe(true);
  expect(parseRedesign(' TRUE ')).toBe(true);
});

it('is off when unset or anything else', () => {
  expect(parseRedesign(undefined)).toBe(false);
  expect(parseRedesign('')).toBe(false);
  expect(parseRedesign('0')).toBe(false);
  expect(parseRedesign('yes')).toBe(false);
});
