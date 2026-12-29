import { describe, expect, it } from 'vitest';

import { keptBlocks, keptLines, laidOut, placeLines, settleLines } from './settled-lines';

/** Wraps like a phone: as many words on a line as fit, the space staying at its end. */
function wrap(text: string, width = 24): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.match(/\S+\s*|\s+/g) ?? []) {
    if ((line + word.trimEnd()).length > width && line !== '') {
      lines.push(line);
      line = '';
    }
    line += word;
    if (word.includes('\n')) {
      lines.push(line);
      line = '';
    }
  }
  return line === '' ? lines : [...lines, line];
}

const words = Array.from({ length: 300 }, (_, at) => `${'word'.slice(at % 4)}${at}`);

describe('settled lines of a long reply', () => {
  it('never changes the lines on screen while the reply grows, nor when it ends', () => {
    let blocks: readonly string[] = [];
    let before: string[] = [];
    let longest = 0;
    for (let count = 1; count <= words.length; count += 1) {
      const text = words.slice(0, count).join(' ');
      blocks = keptBlocks(blocks, text);
      const live = text.slice(blocks.join('').length);
      const lines = wrap(live);
      const drawn = [...blocks.flatMap((block) => wrap(block)), ...lines].map((l) => l.trimEnd());
      // All but the line being written are exactly where they were.
      expect(drawn.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
      before = drawn;
      longest = Math.max(longest, lines.length);
      blocks = settleLines(blocks, text, text.length, lines);
    }
    expect(blocks.length).toBeGreaterThan(5);
    expect(longest).toBeLessThanOrEqual(14);
  });

  it('waits for the letters to take their last colour, and for the lines of this text', () => {
    const text = words.join(' ');
    const lines = wrap(text);
    expect(settleLines([], text, 20, lines)).toEqual([]);
    expect(settleLines([], text, text.length, ['other', ...lines])).toEqual([]);
    // The same drawing told twice moves its lines once.
    const once = settleLines([], text, text.length, lines);
    expect(once).toHaveLength(1);
    expect(settleLines(once, text, text.length, lines)).toBe(once);
  });

  it('lets go of lines that are no longer part of the reply', () => {
    const blocks = ['one two ', 'three four ', 'five '];
    expect(keptBlocks(blocks, 'one two three four five six')).toBe(blocks);
    expect(keptBlocks(blocks, 'one two three')).toEqual(['one two ']);
    expect(keptBlocks(blocks, 'something else')).toEqual([]);
  });
});

describe('the line ends of a reply', () => {
  it('keeps a word on the line it was first drawn on, also when it would fit a line higher', () => {
    const text = 'fleets once crossed only by explorers';
    // Still turning blue to white, "by" is a little too wide for the first line.
    const placed = placeLines('', text.slice(0, 27), 0, ['fleets once crossed only ', 'by']);
    expect(placed).toBe('fleets once crossed only\n');
    // White again it would fit, but its line has begun.
    expect(wrap(laidOut(placed, text), 27)).toEqual(['fleets once crossed only\n', 'by explorers']);
  });

  it('changes no letter but the space at the end of a line', () => {
    const text = words.join(' ');
    const placed = placeLines('', text, 0, wrap(text));
    expect(laidOut(placed, text).replaceAll('\n', ' ')).toBe(text);
    // Drawn again with those line ends, nothing is new.
    const laid = laidOut(placed, text);
    expect(placeLines(placed, laid, 0, wrap(laid))).toBe(placed);
  });

  it('goes on after the blocks that are done, and leaves the lines of an older text alone', () => {
    expect(placeLines('one\n', 'one\ntwo three', 4, ['two ', 'three'])).toBe('one\ntwo\n');
    expect(placeLines('one\n', 'one\ntwo three', 4, ['other ', 'three'])).toBe('one\n');
    expect(placeLines('one\ntwo\n', 'one\ntwo\nthree', 4, ['two\n', 'three'])).toBe('one\ntwo\n');
  });

  it('lets go of line ends that are no longer part of the reply', () => {
    const placed = 'one two\nthree four\n';
    expect(keptLines(placed, 'one two three four five')).toBe(placed);
    expect(keptLines(placed, 'one two three')).toBe('one two\n');
    expect(keptLines(placed, 'something else')).toBe('');
    expect(keptLines('\nHello there\n', '…other words')).toBe('');
  });
});
