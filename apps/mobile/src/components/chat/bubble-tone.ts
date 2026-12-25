import type { Palette } from '@/theme/tokens';

/**
 * The colours drawn inside a chat bubble. The caller's own bubble is solid Twring cyan, so
 * everything inside it (links, code, quotes, times, Show all, the fold) switches to dark ink;
 * every pair here is 4.5:1 or better. A search hit is drawn on the dark tint in either case.
 */
export interface BubbleTone {
  background: string;
  /** An edge only while highlighted; otherwise the bubble is a solid fill. */
  border: string;
  text: string;
  secondary: string;
  link: string;
  /** Behind a code block. */
  inset: string;
  /** The quote edge and its "from" line. */
  quoteEdge: string;
  /** "Show all" and "Copy". */
  action: string;
  /** A file note that would be red on a dark bubble. */
  note: string;
}

export function bubbleTone(palette: Palette, own: boolean, highlighted = false): BubbleTone {
  if (own && !highlighted)
    return {
      background: palette.bubbleOwn,
      border: 'transparent',
      text: palette.bubbleOwnText,
      secondary: palette.bubbleOwnTextSecondary,
      link: palette.bubbleOwnText,
      inset: palette.bubbleOwnInset,
      quoteEdge: palette.bubbleOwnText,
      action: palette.bubbleOwnText,
      note: palette.bubbleOwnText,
    };
  return {
    background: highlighted ? palette.accentTint : palette.surface,
    border: highlighted ? palette.accent : palette.border,
    text: palette.textPrimary,
    secondary: palette.textTertiary,
    link: palette.accent,
    inset: palette.scrimSoft,
    quoteEdge: palette.accent,
    action: palette.accent,
    note: palette.danger,
  };
}
