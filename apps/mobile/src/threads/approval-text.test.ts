import { describe, expect, it } from 'vitest';

import { PIECE_CHARS, PIECE_LINES, textPieces, visibleText } from './approval-text';

const cp = (...points: number[]) => String.fromCodePoint(...points);
/** Pieces cut inside a line join as they are; pieces cut at a line break lost only that break. */
function covers(visible: string, pieces: readonly string[]): boolean {
  let at = 0;
  for (const [index, piece] of pieces.entries()) {
    if (index > 0 && !visible.startsWith(piece, at) && visible[at] === '\n') at += 1;
    else if (index > 0 && visible[at] === '\n') at += 1;
    if (!visible.startsWith(piece, at)) return false;
    at += piece.length;
  }
  return at === visible.length;
}

describe('hidden characters are written out', () => {
  it('leaves ordinary text, line breaks, other scripts and emoji as they are', () => {
    const text = 'rm -rf "/srv/a b" && \\\n  echo héllo 日本語 שלום 😀 **not bold** <b>';
    expect(visibleText(text)).toBe(text);
  });

  it.each([
    ['a control character', 0x1b, '⟨U+001B⟩'],
    ['a carriage return', 0x0d, '⟨U+000D⟩'],
    ['a C1 control', 0x9b, '⟨U+009B⟩'],
    ['a bidi override', 0x202e, '⟨U+202E⟩'],
    ['a bidi isolate', 0x2066, '⟨U+2066⟩'],
    ['a zero-width space', 0x200b, '⟨U+200B⟩'],
    ['a joiner', 0x200d, '⟨U+200D⟩'],
    ['a line separator', 0x2028, '⟨U+2028⟩'],
    ['a soft hyphen', 0xad, '⟨U+00AD⟩'],
    ['a byte order mark', 0xfeff, '⟨U+FEFF⟩'],
    ['a no-break space', 0xa0, '⟨U+00A0⟩'],
    ['a Hangul filler', 0x3164, '⟨U+3164⟩'],
    ['a tag character', 0xe0041, '⟨U+E0041⟩'],
    ['half of a pair', 0xd83d, '⟨U+D83D⟩'],
  ])('%s', (_name, point, shown) => {
    expect(visibleText(`a${cp(point)}b`)).toBe(`a${shown}b`);
  });

  it('leaves the emoji style after a sign, and writes it out anywhere else', () => {
    const style = cp(0xfe0f);
    expect(visibleText(`\u26a0${style} Careful`)).toBe(`\u26a0${style} Careful`);
    expect(visibleText(`\u26a0${style}${style}`)).toBe(`\u26a0${style}⟨U+FE0F⟩`);
    expect(visibleText(`rm${style}`)).toBe('rm⟨U+FE0F⟩');
  });

  it('counts a run instead of repeating it, and shows a tab as an arrow', () => {
    expect(visibleText(`a${cp(0x200b).repeat(12)}b`)).toBe('a⟨U+200B ×12⟩b');
    expect(visibleText('\tx')).toBe('⇥   x');
  });
});

describe('the pieces are the whole text', () => {
  it('keeps a short request in one piece', () => {
    expect(textPieces('cd a &&\nls')).toEqual(['cd a &&\nls']);
  });

  it('cuts one line of 20,000 characters without losing or splitting anything', () => {
    for (const line of ['x'.repeat(20_000), `x${'😀'.repeat(9_999)}`, 'ab cd '.repeat(3_333)]) {
      const pieces = textPieces(line);
      expect(pieces.join('')).toBe(line);
      for (const piece of pieces) {
        expect(piece.length).toBeLessThanOrEqual(PIECE_CHARS);
        expect(piece.charCodeAt(0) & 0xfc00).not.toBe(0xdc00);
      }
    }
    expect(textPieces('ab cd '.repeat(400))[0].endsWith(' ')).toBe(true);
  });

  it('limits the lines of a piece, and keeps empty lines', () => {
    const text = Array.from({ length: 401 }, (_, i) => (i % 3 ? `line ${i}` : '')).join('\n');
    const pieces = textPieces(text);
    expect(pieces.join('\n')).toBe(text);
    for (const piece of pieces) expect(piece.split('\n').length).toBeLessThanOrEqual(PIECE_LINES);
  });

  it('covers long and short lines mixed', () => {
    const text = ['a', 'b'.repeat(2_500), '', 'c'.repeat(1_000), 'd'].join('\n');
    expect(covers(text, textPieces(text))).toBe(true);
  });

  it('stays quick for the worst text the server lets through', () => {
    const worst = `a${cp(0x200b)}`.repeat(10_000);
    const started = performance.now();
    const pieces = textPieces(visibleText(worst));
    expect(performance.now() - started).toBeLessThan(500);
    expect(pieces.length).toBeLessThan(120);
    expect(textPieces('\n'.repeat(19_999)).length).toBeLessThanOrEqual(500);
  });
});
