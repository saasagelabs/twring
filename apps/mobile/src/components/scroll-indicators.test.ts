import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { expect, it } from 'vitest';

// The owner's rule: no scroll bars on any screen. Every scrolling list hides its indicator, so a
// new one fails here instead of on a phone.
const SRC = join(__dirname, '..');
const SCROLLERS =
  /<(ScrollView|FlatList|SectionList|Animated\.ScrollView|Animated\.FlatList)(?=[\s/>])/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [path] : [];
  });
}

/** The opening tag starting at `start`, up to its closing `>` (skipping `>` inside braces). */
function openingTag(text: string, start: number): string {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (char === '>' && depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

it('every scrolling list in the app hides its scroll bar', () => {
  const missing: string[] = [];
  let found = 0;
  for (const file of sources(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(SCROLLERS)) {
      found += 1;
      const tag = openingTag(text, match.index);
      const prop = /\bhorizontal\b/.test(tag)
        ? 'showsHorizontalScrollIndicator={false}'
        : 'showsVerticalScrollIndicator={false}';
      if (!tag.includes(prop)) missing.push(`${relative(SRC, file)}: ${match[1]} needs ${prop}`);
    }
  }
  expect(found).toBeGreaterThan(0);
  expect(missing).toEqual([]);
});
