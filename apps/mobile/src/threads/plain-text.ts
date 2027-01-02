import { messageBlocks, shownText } from './presentation';

/** A message as its bubble reads, without the marks behind bold words, code blocks and links. */
export function plainText(text: string): string {
  return messageBlocks(text)
    .map((parts) => parts.map(shownText).join(''))
    .join('\n');
}

/** Android draws nothing for a text taller than its largest texture, so long ones are cut. */
export const PIECE_CHARS = 2_000;

/**
 * Cuts text into pieces drawn one under the other: at the end of a paragraph where there is one,
 * else at a line, a word, or anywhere. A piece cut between paragraphs keeps their empty line.
 */
export function textPieces(text: string, size: number = PIECE_CHARS): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const head = rest.slice(0, size);
    const paragraph = head.lastIndexOf('\n\n');
    const line = head.lastIndexOf('\n');
    const word = head.lastIndexOf(' ');
    let end = size;
    let skip = 0;
    if (paragraph > 0) [end, skip] = [paragraph + 1, 1];
    else if (line > 0) [end, skip] = [line, 1];
    else if (word > 0) [end, skip] = [word, 1];
    // Never between the two halves of an emoji.
    else if (/[\uD800-\uDBFF]$/.test(head)) end = size - 1;
    pieces.push(rest.slice(0, end));
    rest = rest.slice(end + skip);
  }
  if (rest) pieces.push(rest);
  return pieces;
}
