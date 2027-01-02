import { shownText, type TextSegment } from '@/threads/presentation';

import { letterColor, stretches, UNSEEN, type RevealFrame } from './reveal';

/** Letters of one look: settled when it has no `color`. */
export interface Piece {
  text: string;
  kind: TextSegment['kind'];
  color?: string;
  /** Where a link goes. */
  url?: string;
}

export interface LiveBlock {
  /** The whole code, for Copy; undefined for text. */
  code?: string;
  lines: Piece[][];
}

/** The letters of a message without its marks, blocks apart by a line break. */
export function blocksText(blocks: TextSegment[][]): string {
  return blocks.map((parts) => parts.map(shownText).join('')).join('\n');
}

/** What to draw of `blocks` in this frame of their `blocksText`, line by line. */
export function liveBlocks(
  blocks: TextSegment[][],
  frame: RevealFrame,
  colors: { first: string; text: string; link: string },
): LiveBlock[] {
  const out: LiveBlock[] = [];
  let at = 0;
  for (const parts of blocks) {
    if (at >= frame.held) break;
    const lines: Piece[][] = [[]];
    for (const part of parts) {
      const from = at;
      at += shownText(part).length;
      const ink = part.kind === 'link' ? colors.link : colors.text;
      for (const stretch of stretches(frame, from, at)) {
        const color = stretch.unseen
          ? UNSEEN
          : stretch.age === undefined
            ? undefined
            : letterColor(stretch.age, colors.first, ink);
        stretch.text.split('\n').forEach((line, index) => {
          if (index > 0) lines.push([]);
          if (line === '') return;
          lines.at(-1)?.push({
            text: line,
            kind: part.kind,
            ...(color !== undefined && { color }),
            ...(part.kind === 'link' && { url: part.value }),
          });
        });
      }
    }
    // The line break after the block.
    at += 1;
    out.push({ lines, ...(parts[0]?.kind === 'code' && { code: parts[0].value }) });
  }
  return out;
}
