/** Lines of a reply that stay in the text that is still being written. */
const LIVE_LINES = 6;
/** Settled lines wait until there are this many: a move costs a new layout. */
const MOVED_LINES = 8;

/**
 * A long reply is drawn as blocks of whole lines that never change again, and the text that is
 * still growing after them. Cut anywhere else, or cut off at the top, every line would wrap anew
 * and the words would jump. `lines` are those the phone drew of the growing text; `settled` is
 * how far the letters have taken their last colour.
 */
export function settleLines(
  blocks: readonly string[],
  text: string,
  settled: number,
  lines: readonly string[],
): readonly string[] {
  if (lines.length < LIVE_LINES + MOVED_LINES) return blocks;
  const start = blocks.join('').length;
  const done = lines.slice(0, -LIVE_LINES).join('');
  // Drawn from an older text, or not the letters as they were given: leave it as it is.
  if (start + done.length > settled || !text.startsWith(done, start)) return blocks;
  return [...blocks, done];
}

/** The blocks that are still the start of `text`: an answer that was cut short may lose some. */
export function keptBlocks(blocks: readonly string[], text: string): readonly string[] {
  let end = 0;
  const lost = blocks.findIndex((block) => {
    const same = text.startsWith(block, end);
    end += block.length;
    return !same;
  });
  return lost === -1 ? blocks : blocks.slice(0, lost);
}

/**
 * The text with the line ends it was drawn with, as far as they are known: `placed` is every
 * finished line, its last space turned into a line end.
 */
export function laidOut(placed: string, text: string): string {
  return placed + text.slice(placed.length);
}

/**
 * Keeps the line ends of all but the line being written. A word still turning to its last colour is
 * drawn a little wider than a finished one, so at the edge of a line it would go to the next line
 * and come back up a moment later. `lines` are those drawn of `laid` from `start` on.
 */
export function placeLines(
  placed: string,
  laid: string,
  start: number,
  lines: readonly string[],
): string {
  const done = lines.slice(0, -1);
  // Drawn from an older text: the next drawing tells.
  if (!laid.startsWith(done.join(''), start)) return placed;
  const next = laid.slice(0, start) + done.map((line) => line.replace(/[^\S\n]$/, '\n')).join('');
  return next.length > placed.length ? next : placed;
}

/** The finished lines that are still the start of `text`: an answer cut short may lose some. */
export function keptLines(placed: string, text: string): string {
  for (let at = 0; at < placed.length; at += 1) {
    const now = text[at];
    if (now === placed[at] || (placed[at] === '\n' && now !== undefined && /\s/.test(now)))
      continue;
    return at === 0 ? '' : placed.slice(0, placed.lastIndexOf('\n', at - 1) + 1);
  }
  return placed;
}
