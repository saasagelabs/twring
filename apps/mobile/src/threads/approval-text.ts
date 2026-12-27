/**
 * The full text of a long approval (ADR-065) as this phone draws it. It is agent text the person
 * decides on, so nothing in it may hide or reorder the rest: every character that would not show
 * is written out, and the text is cut into pieces the phone can lay out quickly.
 */

/** Spaces that look like a space (or like nothing) but are not one to a computer. */
const ODD_SPACES: ReadonlySet<number> = new Set([
  0xa0, 0x1680, 0x202f, 0x205f, 0x2800, 0x3000, 0x3164, 0xffa0, 0x115f, 0x1160,
]);

/** Inclusive ranges that draw nothing, move the cursor, or change the reading order. */
const HIDDEN: readonly (readonly [number, number])[] = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x61c, 0x61c],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x2000, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  // A half of a pair on its own, and private use: no agreed picture.
  [0xd800, 0xf8ff],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xfff0, 0xfffb],
  [0xfffe, 0xffff],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0000, 0x10ffff],
];

function isHidden(point: number): boolean {
  if (point >= 0x20 && point < 0x7f) return false;
  return ODD_SPACES.has(point) || HIDDEN.some(([from, to]) => point >= from && point <= to);
}

/** Follows a sign to draw it as an emoji: there it changes nothing a person reads. */
const EMOJI_STYLE = 0xfe0f;
const isPicture = (point: number): boolean =>
  (point >= 0x2190 && point <= 0x2bff) || (point >= 0x1f000 && point <= 0x1faff);

const NEWLINE = 0x0a;
const TAB = 0x09;

/** The text with every hidden character written out: `⟨U+202E⟩`, or `⟨U+200B ×12⟩` for a run. */
export function visibleText(text: string): string {
  const out: string[] = [];
  let run = 0;
  let count = 0;
  let last = 0;
  const flush = () => {
    if (count === 0) return;
    const name = `U+${run.toString(16).toUpperCase().padStart(4, '0')}`;
    out.push(count === 1 ? `⟨${name}⟩` : `⟨${name} ×${count}⟩`);
    count = 0;
  };
  for (const char of text) {
    const point = char.codePointAt(0)!;
    const before = last;
    last = point;
    if (point === EMOJI_STYLE && isPicture(before)) {
      out.push(char);
      continue;
    }
    if (point === NEWLINE || point === TAB || !isHidden(point)) {
      flush();
      out.push(point === TAB ? '⇥   ' : char);
      continue;
    }
    if (point !== run) flush();
    run = point;
    count += 1;
  }
  flush();
  return out.join('');
}

/** Small enough that a phone lays one piece out at once, and iOS can draw it in one layer. */
export const PIECE_CHARS = 1000;
export const PIECE_LINES = 40;

/** Where to cut a line longer than one piece: after a space when one is near, never inside a pair. */
function cutAt(line: string, from: number): number {
  const end = from + PIECE_CHARS;
  if (end >= line.length) return line.length;
  const space = line.lastIndexOf(' ', end - 1);
  if (space > end - 100 && space > from) return space + 1;
  const code = line.charCodeAt(end);
  return code >= 0xdc00 && code <= 0xdfff ? end - 1 : end;
}

/**
 * Cuts visible text into pieces drawn one under the other. Joined again they are the whole text:
 * a line break between two pieces is dropped, as starting the next piece already shows it.
 */
export function textPieces(visible: string): string[] {
  const pieces: string[] = [];
  let lines: string[] = [];
  let chars = 0;
  const flush = () => {
    if (!lines.length) return;
    pieces.push(lines.join('\n'));
    lines = [];
    chars = 0;
  };
  for (const line of visible.split('\n')) {
    if (lines.length >= PIECE_LINES || chars + line.length > PIECE_CHARS) flush();
    let from = 0;
    while (line.length - from > PIECE_CHARS) {
      const to = cutAt(line, from);
      pieces.push(line.slice(from, to));
      from = to;
    }
    lines.push(line.slice(from));
    chars += line.length - from + 1;
  }
  flush();
  return pieces;
}
