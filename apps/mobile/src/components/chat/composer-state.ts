export const COMPOSER_LIMIT = 4000;
/** The message box's line height, before the phone's text size. */
export const COMPOSER_LINE_HEIGHT = 22;
const MIN_HEIGHT = 24;
const MAX_HEIGHT = 144;
/** The box's height for the text height the input reports. */
export function composerHeight(contentHeight: number): number {
  return Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, contentHeight));
}
/**
 * The size to draw. An iPhone sizes the box from its text by itself, growing and shrinking; it
 * reports a text height only when the box changes size, so a height set here would never change.
 * Text set from code is first measured as the old text: `remeasure` changes then, and turns into
 * a width limit that shows nothing but makes the iPhone measure again.
 *
 * Android keeps measuring the old text just after Send empties the box, so it needs the height,
 * but then it reports the box's own height (or nothing) and would stay tall. Held under two lines,
 * the empty box is laid out again and reports its real one-line height, which is below this limit.
 */
export function composerBox(
  height: number,
  {
    empty,
    fontScale,
    android,
    remeasure = 0,
  }: { empty: boolean; fontScale: number; android: boolean; remeasure?: number },
): { height: number } | { minHeight: number; maxHeight: number; minWidth: number } {
  if (!android) return { minHeight: MIN_HEIGHT, maxHeight: MAX_HEIGHT, minWidth: remeasure % 2 };
  if (!empty) return { height };
  const limit = Math.ceil(COMPOSER_LINE_HEIGHT * 1.25 * Math.max(1, fontScale));
  return { height: Math.min(height, limit) };
}
export function canSend(text: string, files = 0): boolean {
  return text.trim().length > 0 || files > 0;
}
/** In a private chat with no stored consent (or still loading), the mic asks first. */
export function micPress(askBeforeVoice: boolean): 'ask' | 'record' {
  return askBeforeVoice ? 'ask' : 'record';
}
export function composerAction(
  text: string,
  disabled: boolean,
  files = 0,
): 'send' | 'mic' | 'none' {
  return disabled ? 'none' : canSend(text, files) ? 'send' : 'mic';
}
