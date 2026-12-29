/** Most of the agent's reply the call screen lays out; earlier words have rolled off the top. */
export const REPLY_TAIL_CHARS = 600;
/** How far the start of a long reply moves at once. */
export const REPLY_TAIL_STEP = 200;
/** Most of what the caller said that the call screen lays out. */
export const CAPTION_TAIL_CHARS = 300;

/**
 * The last `max` characters of `text`, starting on a word, with a leading `…` when cut. Bounds
 * layout work on a long answer; the band only shows its last lines anyway. With a `step` the start
 * moves that many characters at a time, so the lines on screen don't wrap anew at every word.
 */
export function captionTail(text: string, max: number, step = 1): string {
  if (text.length <= max) return text;
  const from = Math.ceil((text.length - max) / step) * step;
  const space = text.indexOf(' ', from);
  const rest = space === -1 || space + 1 >= text.length ? text.slice(from) : text.slice(space + 1);
  return rest.startsWith('…') ? rest : `…${rest}`;
}

/** Enough letters to find a place in the reply by. */
const PLACE_CHARS = 12;

/**
 * The reply so far, whole, from the text sent `next`. Past a few hundred characters the server
 * sends only the end of what was said, after a `…`, and its start moves with every word: the words
 * already here keep their place, and only the new ones are added.
 */
export function continued(before: string, next: string): string {
  if (!next.startsWith('…')) return next;
  const end = next.slice(1);
  const place = end.slice(0, PLACE_CHARS);
  if (place === '') return next;
  for (let at = before.indexOf(place); at !== -1; at = before.indexOf(place, at + 1)) {
    const known = before.slice(at);
    if (end.startsWith(known)) return before.slice(0, at) + end;
  }
  return next;
}

const SENTENCE_END = /[.!?…]/;

/**
 * What a screen reader is given for the agent's reply. It changes only when a sentence ends, or
 * when the reply is final, so streaming words are not read again one by one: while the agent
 * speaks it is the last finished sentence ('' before the first one ends).
 */
export function readableReply(text: string, final: boolean): string {
  const trimmed = text.trim();
  if (final) return trimmed;
  // A leading `…` only says the start was clipped; it ends no sentence.
  const clipped = trimmed.startsWith('…');
  const body = trimmed.replace(/^…+/, '');
  let end = -1;
  for (let index = body.length - 1; index >= 0; index -= 1) {
    if (!SENTENCE_END.test(body[index] ?? '')) continue;
    const next = body[index + 1];
    // "3.5" or "e.g." mid-word is not a sentence end; the end of the text or a space is.
    if (next === undefined || /\s/.test(next)) {
      end = index;
      break;
    }
  }
  if (end === -1) return '';
  let start = -1;
  for (let index = end - 1; index >= 0; index -= 1) {
    if (SENTENCE_END.test(body[index] ?? '') && /\s/.test(body[index + 1] ?? '')) {
      start = index;
      break;
    }
  }
  // Clipped with one sentence end: what comes before it is the tail of a cut sentence.
  if (start === -1 && clipped) return '';
  return body.slice(start + 1, end + 1).trim();
}
