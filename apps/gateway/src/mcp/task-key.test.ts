import { describe, expect, it } from 'vitest';

import { taskKeyFor } from './task-key';

describe('taskKeyFor', () => {
  // Made with `key_for` of the Hermes plugin.
  it.each([
    ['Send the report', 't-8b8a20d8e0c659fe29c0213c'],
    ['  send THE report!  ', 't-8b8a20d8e0c659fe29c0213c'],
    ['Stra\u00dfe \u1f48\u03b4\u03c5\u03c3\u03c3\u03b5\u03cd\u03c2', 't-5a891899363dbe5a10fef866'],
    ['Isparta \u0130stanbul \u0131s\u0131', 't-d8a7df475fe05c6b694af901'],
    ['re-do: \u201cx\u201d\u2026', 't-45f45fe341dad3a7a8ff2c60'],
    ['???', 't-a03b221c6c6eae7122ca5169'],
    [
      '\u0b85\u0bb1\u0bbf\u0b95\u0bcd\u0b95\u0bc8 \u0b85\u0ba9\u0bc1\u0baa\u0bcd\u0baa\u0bc1',
      't-f03e001122ce392e6d5023f7',
    ],
    ['\uff46\uff55\uff4c\uff4c \ufb01t', 't-7e826ae3b727a27633b7ed1a'],
    ['a\u200bb\u202ec', 't-bd1b09f907871923193bb634'],
    ['\ud83d\udc69\u200d\ud83d\udc69\u200d\ud83d\udc67 trip', 't-5385c86f09842b281d292c3e'],
  ])('names %j as the Hermes plugin does', (words, key) => {
    expect(taskKeyFor(words)).toBe(key);
  });
});
