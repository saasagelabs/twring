/** Lines of a reply that stay in the text that is still being written. */
const LIVE_LINES = 6;
/** Settled lines wait until there are this many: a move costs a new layout. */
const MOVED_LINES = 8;
/** Shorter than this, there is nothing to move yet, and its lines need not be read. */
export const SETTLE_CHARS = 400;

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
