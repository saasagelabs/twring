/** How long a letter takes from Twring blue to the colour of the text. */
export const LETTER_FADE_MS = 360;
/** How far the letters run behind the text that has arrived. */
export const CHAT_LAG_MS = 320;
/** Shorter on a call, where the words belong to the voice. */
export const CALL_LAG_MS = 160;
/** The slowest the letters go while any are waiting: the last ones never crawl. */
const MIN_PER_MS = 0.012;
/** The fastest: an answer that comes all at once still flows in instead of rushing by. */
const MAX_PER_MS = 0.5;
/** On a call: well ahead of any voice, yet the last words can be followed when they come at once. */
export const CALL_MAX_PER_MS = 0.05;
/** A line of Twring's own comes whole: it is written at about the speed the voice says it. */
export const LINE_MAX_PER_MS = 0.016;
/** An answer this long did not just begin. */
const ALREADY_SAID_CHARS = 80;
/** Another text in place of one longer than this is no new answer: its words are simply there. */
const REPLACED_CHARS = 80;
/** The longest step taken at once, so a stalled frame does not drop a block of text in. */
const MAX_STEP_MS = 64;

/** Letters that appeared in the same frame, `age` ms ago. */
export interface LetterRun {
  from: number;
  to: number;
  age: number;
}

/** One frame: what is shown of `text`, and which letters are still turning. */
export interface RevealFrame {
  text: string;
  /** Letters shown. */
  shown: number;
  /** End of the word being shown: laid out unseen, so a line never breaks in the middle of it. */
  held: number;
  runs: readonly LetterRun[];
}

// Scripts whose letters stand alone. Anything else (Tamil, Hindi, emoji) joins its neighbours, so
// it appears a word at a time: cut in two, it would be drawn wrongly.
const ALONE = /[\u0020-\u007E\u00A0-\u024F\u2010-\u2027\u20AC]/;
const SPACE = /\s/;
// Chinese, Japanese and Korean: written without spaces, and each character is a word of its own.
const WIDE = /[\u3040-\u3098\u309B-\u30FF\u3400-\u9FFF\uAC00-\uD7AF\uFF00-\uFFEF]/;

function wordEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && !SPACE.test(text[end] ?? '') && !WIDE.test(text[end] ?? '')) end += 1;
  return end;
}

function nextEnd(text: string, from: number): number {
  const end = wordEnd(text, from);
  if (end === from) return from + 1;
  for (let index = from; index < end; index += 1)
    if (!ALONE.test(text[index] ?? '')) return index > from ? index : end;
  return from + 1;
}

/**
 * Lets text that arrives in uneven blocks flow out letter by letter at an even pace, faster while
 * more is waiting. Holds no timer: the caller steps it once a frame.
 */
export class Reveal {
  private text = '';
  /** Letters due, in fractions; `shown` follows in whole letters or words. */
  private due = 0;
  private shown = 0;
  private perMs = 0;
  private last: number | undefined;
  private born: { from: number; to: number; at: number }[] = [];

  constructor(
    private readonly lagMs: number,
    private readonly maxPerMs = MAX_PER_MS,
  ) {}

  /** The text so far. Letters already shown stay, up to where the new text differs. */
  to(text: string): void {
    if (text === this.text) return;
    let same = 0;
    const most = Math.min(this.shown, text.length);
    if (text.startsWith(this.text.slice(0, most))) same = most;
    else while (same < most && text[same] === this.text[same]) same += 1;
    // Not even the first letters are the same (a leading `…` may be): the place was lost.
    if (same <= 1 && this.shown > REPLACED_CHARS && text.length > REPLACED_CHARS) {
      this.finish(text);
      return;
    }
    this.text = text;
    if (same < this.shown) {
      this.shown = same;
      this.due = same;
      this.born = this.born
        .filter((run) => run.from < same)
        .map((run) => ({ ...run, to: Math.min(run.to, same) }));
    }
  }

  /** Everything at once: reduced motion, or nothing left to watch. */
  finish(text: string): RevealFrame {
    this.text = text;
    this.shown = text.length;
    this.due = text.length;
    this.perMs = 0;
    this.born = [];
    return this.frame();
  }

  get moving(): boolean {
    return this.shown < this.text.length || this.born.length > 0;
  }

  step(now: number): RevealFrame {
    const dt = this.last === undefined ? 16 : Math.min(MAX_STEP_MS, Math.max(0, now - this.last));
    this.last = now;
    const waiting = this.text.length - this.due;
    if (waiting > 0) {
      // The speed itself changes gradually, so a new block is not seen as a jolt.
      this.perMs +=
        (Math.min(this.maxPerMs, waiting / this.lagMs) - this.perMs) *
        (1 - Math.exp((-dt * 4) / this.lagMs));
      this.due = Math.min(this.text.length, this.due + Math.max(this.perMs, MIN_PER_MS) * dt);
    } else this.perMs *= Math.exp((-dt * 4) / this.lagMs);
    const from = this.shown;
    while (this.shown < this.due) {
      const end = nextEnd(this.text, this.shown);
      // Half a letter is not due yet; a joined word comes as soon as its first letter is.
      if (end === this.shown + 1 && end > this.due) break;
      this.shown = end;
    }
    this.due = Math.max(this.due, this.shown);
    if (this.shown > from) this.born.push({ from, to: this.shown, at: now });
    this.born = this.born.filter((run) => now - run.at < LETTER_FADE_MS);
    return this.frame(now);
  }

  /** As it was last stepped, so another view can take over in the middle of it. */
  frame(now = this.last ?? 0): RevealFrame {
    const inWord = this.shown > 0 && !SPACE.test(this.text[this.shown - 1] ?? '');
    return {
      text: this.text,
      shown: this.shown,
      held: inWord ? wordEnd(this.text, this.shown) : this.shown,
      runs: this.born.map(({ from, to, at }) => ({ from, to, age: Math.max(0, now - at) })),
    };
  }
}

/**
 * The reveal of words on a call. `already`: their first letters, seen before, are simply there.
 * `ownLine`: a line of Twring's own, which always just began, however long it is.
 */
export function callReveal(text: string, already = '', ownLine = false): Reveal {
  const reveal = new Reveal(CALL_LAG_MS, ownLine ? LINE_MAX_PER_MS : CALL_MAX_PER_MS);
  // Opened in the middle of an answer: what was already said is simply there.
  if (!ownLine && text.length > ALREADY_SAID_CHARS) reveal.finish(text);
  else if (already !== '') reveal.finish(already);
  return reveal;
}

/**
 * Letters laid out but not shown yet. Never `transparent`: React Native reads that as no colour at
 * all on a part of a text, and draws the part in the colour of the text around it.
 */
export const UNSEEN = 'rgba(0, 0, 0, 0.01)';

/** A stretch of text drawn in one colour: settled, still turning (`age`), or `unseen`. */
export interface Stretch {
  text: string;
  age?: number;
  unseen?: true;
}

/** What to draw of the letters `from` to `to` of a frame. */
export function stretches(frame: RevealFrame, from: number, to: number): Stretch[] {
  const out: Stretch[] = [];
  const settled = frame.runs[0]?.from ?? frame.shown;
  const add = (start: number, end: number, extra?: Omit<Stretch, 'text'>) => {
    const a = Math.max(start, from);
    const b = Math.min(end, to);
    if (b > a) out.push({ text: frame.text.slice(a, b), ...extra });
  };
  add(0, settled);
  for (const run of frame.runs) add(run.from, run.to, { age: run.age });
  // Letter by letter, as they will be drawn: parts take a little more room than a whole word, and a
  // word at the edge of a line must not find out halfway that it does not fit.
  for (let at = frame.shown; at < frame.held;) {
    const end = Math.min(frame.held, nextEnd(frame.text, at));
    add(at, end, { unseen: true });
    at = end;
  }
  return out;
}

const channels = (hex: string) =>
  [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];

/** The colour of a letter this old: out of nothing in `first`, settling into `ink` (both #RRGGBB). */
export function letterColor(age: number, first: string, ink: string): string {
  const left = 1 - Math.min(1, Math.max(0, age / LETTER_FADE_MS));
  // Never quite nothing, for the same reason as `UNSEEN`.
  const seen = Math.max(0.01, 1 - left * left);
  const start = channels(first);
  const mixed = channels(ink).map((value, at) =>
    Math.round((start[at] ?? value) + (value - (start[at] ?? value)) * seen * seen),
  );
  return `rgba(${mixed.join(', ')}, ${seen.toFixed(3)})`;
}

/**
 * Markdown that is still being written, without its loose ends: an open bold or code part is drawn
 * as one from its first letter, and a half link waits, so no letter shown has to change place.
 */
export function closeMarkdown(text: string): string {
  if ((text.split('```').length - 1) % 2 === 1) {
    const open = text.lastIndexOf('```');
    return text.indexOf('\n', open) === -1
      ? text.slice(0, open)
      : `${text.replace(/`{1,2}$/, '')}\`\`\``;
  }
  const lineAt = text.lastIndexOf('\n') + 1;
  let line = text.slice(lineAt).replace(/(^|[^`])`{1,2}$/, '$1');
  line = line.replace(/\[[^\]\n]{0,200}(?:\](?:\([^)\s]*)?)?$/, '');
  if ((line.split('**').length - 1) % 2 === 1) {
    const bold = line.slice(line.lastIndexOf('**') + 2).replace(/\*$/, '');
    if (bold.trim() === '') line = line.replace(/\*\*\s*\*?$/, '');
    // "2 ** 3" is not bold: bold starts right at its marks.
    else if (!/^\s/.test(bold)) line = `${line.replace(/\*$/, '')}**`;
  } else line = line.replace(/(^|[^*])\*$/, '$1');
  return text.slice(0, lineAt) + line;
}
