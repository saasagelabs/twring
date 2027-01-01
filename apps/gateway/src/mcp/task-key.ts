import { createHash } from 'node:crypto';

import { sanitizeRingText } from '@twring/contracts';

/**
 * Python's `casefold`, which `str.toLowerCase` is not: `Straße` is `strasse`, and a Greek sigma is
 * the same at the end of a word. Only Cherokee letters and the newest of Unicode come out otherwise.
 */
const fold = (text: string) =>
  Array.from(text, (char) => (char === 'ı' ? char : char.toUpperCase().toLowerCase()))
    .join('')
    .replaceAll('ß', 'ss')
    .replaceAll('ς', 'σ');

/**
 * The key of a job an AI app names in its own words, the same when it says them again, as the Hermes
 * plugin makes it (`key_for` in integrations/hermes/twring_tasks.py). A hash, so it holds no words.
 */
export function taskKeyFor(words: string): string {
  const plain = fold(sanitizeRingText(words).normalize('NFKC'));
  const bare = plain
    .replace(/[.,!?;:'"\u2018\u2019\u201c\u201d\u2026-]/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean)
    .join(' ');
  return `t-${createHash('sha256')
    .update(bare || plain)
    .digest('hex')
    .slice(0, 24)}`;
}
