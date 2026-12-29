/** Most of what the caller said that the call screen lays out. */
export const CAPTION_TAIL_CHARS = 300;

/**
 * The last `max` characters of `text`, starting on a word, with a leading `…` when cut. Bounds
 * layout work on a long text; the band only shows its last lines anyway.
 */
export function captionTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const from = text.length - max;
  const space = text.indexOf(' ', from);
  const rest = space === -1 || space + 1 >= text.length ? text.slice(from) : text.slice(space + 1);
  return rest.startsWith('…') ? rest : `…${rest}`;
}

/** Enough letters to find a place in the reply by. */
const PLACE_CHARS = 12;

/** Where `part` starts in `text`, running past its end or lying inside it; -1 when nowhere. */
function placeOf(part: string, text: string): number {
  const place = part.slice(0, PLACE_CHARS);
  if (place === '') return -1;
  for (let at = text.indexOf(place); at !== -1; at = text.indexOf(place, at + 1))
    if (part.startsWith(text.slice(at))) return at;
  return text.lastIndexOf(part);
}

/**
 * The reply so far from the text sent `next`, with every word in the place it already had. Past a
 * few hundred characters the server sends only the end of what was said, after a `…`, and that
 * start moves with every word; when the voice is done it sends the whole reply again.
 */
export function continued(before: string, next: string): string {
  const joined = before.startsWith('…');
  const known = joined ? before.slice(1) : before;
  if (next.startsWith('…')) {
    const end = next.slice(1);
    const at = placeOf(end, known);
    if (at !== -1) return (joined ? '…' : '') + known.slice(0, at) + end;
    const from = joined ? placeOf(known, end) : -1;
    return from === -1 ? next : `…${end.slice(from)}`;
  }
  // Joined in the middle of it: what came before that stays out, or every line would move.
  const at = joined ? placeOf(known, next) : -1;
  return at === -1 ? next : `…${next.slice(at)}`;
}

const SENTENCE_END = /[.!?…]/;

/**
 * A reply as lines on the call screen: a new paragraph starts on the next line, without an empty
 * one between. With it the words would move up two lines at once, and the first word come late.
 */
export function withoutEmptyLines(text: string): string {
  return text.replace(/\s*\n\s*/g, '\n').trim();
}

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
