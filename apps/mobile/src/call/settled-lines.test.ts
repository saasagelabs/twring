import { describe, expect, it } from 'vitest';

import { keptBlocks, settleLines } from './settled-lines';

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
