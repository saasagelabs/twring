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

// A multiline TextInput (directly or through Field) scrolls inside itself once its text outgrows
// its box. React Native has no prop for that indicator, so on iOS the native side hides it for
// every RCTUITextView (modules/cord-call-service/ios/CordNoScrollBars.swift); Android's EditText
// draws none. This keeps that native hider wired up for as long as the app has multiline inputs.
const MULTILINE_INPUTS = /<(TextInput|Field)(?=[\s/>])/g;
const NATIVE = join(SRC, '..', 'modules', 'cord-call-service');

it('every multiline text input hides its scroll bar (iOS native hider is wired)', () => {
  const multiline: string[] = [];
  for (const file of sources(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(MULTILINE_INPUTS)) {
      if (/\bmultiline\b/.test(openingTag(text, match.index))) {
        multiline.push(`${relative(SRC, file)}: ${match[1]}`);
      }
    }
  }
  expect(multiline.length).toBeGreaterThan(0);

  const config = JSON.parse(readFileSync(join(NATIVE, 'expo-module.config.json'), 'utf8')) as {
    apple?: { appDelegateSubscribers?: string[] };
  };
  expect(config.apple?.appDelegateSubscribers).toContain('CordNoScrollBarsAppDelegateSubscriber');
  const swift = readFileSync(join(NATIVE, 'ios', 'CordNoScrollBars.swift'), 'utf8');
  expect(swift).toContain('class CordNoScrollBarsAppDelegateSubscriber');
  expect(swift).toContain('CordNoScrollBars.install()');
  expect(swift).toContain('NSClassFromString("RCTUITextView")');
  expect(swift).toContain('showsVerticalScrollIndicator = false');
});
