import { describe, expect, it } from 'vitest';

import { PIECE_CHARS, plainText, textPieces } from './plain-text';

describe('plainText', () => {
  it('reads as the bubble does, without the marks', () => {
    expect(plainText('**Done.** See [the page](https://example.com).')).toBe('Done. See the page.');
    expect(plainText('Run this:\n```sh\nls -la\n```\nThen look.')).toBe(
      'Run this:\nls -la\nThen look.',
    );
  });
});

describe('textPieces', () => {
  it('keeps a short text whole and an empty one empty', () => {
    expect(textPieces('hello')).toEqual(['hello']);
    expect(textPieces('')).toEqual([]);
  });
  it('cuts long text at the end of a paragraph and loses nothing', () => {
    const paragraph = 'word '.repeat(150).trim();
    const text = Array.from({ length: 12 }, () => paragraph).join('\n\n');
    const pieces = textPieces(text);
    expect(pieces.length).toBeGreaterThan(3);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(PIECE_CHARS);
    // Every piece but the last keeps the empty line that follows it.
    expect(pieces.slice(0, -1).every((piece) => piece.endsWith('word\n'))).toBe(true);
    expect(pieces.join('\n')).toBe(text);
  });
  it('falls back to a line, then a word, then anywhere but inside an emoji', () => {
    expect(textPieces('aaaa\nbbbb', 6)).toEqual(['aaaa', 'bbbb']);
    expect(textPieces('aaaa bbbb', 6)).toEqual(['aaaa', 'bbbb']);
    expect(textPieces('aaaaaaaa', 6)).toEqual(['aaaaaa', 'aa']);
    expect(textPieces('aaa\u{1F600}b', 4)).toEqual(['aaa', '\u{1F600}b']);
  });
});
