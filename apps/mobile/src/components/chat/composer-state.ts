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
 * The height to draw. When Send empties the box, Android reports the box's own height (or
 * nothing), so it would stay tall. Held under two lines, the empty box is laid out again and then
 * reports its real one-line height, which is below this limit. iPhone reports the placeholder's
 * height, which may be two lines, so it is left alone.
 */
export function composerShownHeight(
  height: number,
  { empty, fontScale, android }: { empty: boolean; fontScale: number; android: boolean },
): number {
  if (!android || !empty) return height;
  return Math.min(height, Math.ceil(COMPOSER_LINE_HEIGHT * 1.25 * Math.max(1, fontScale)));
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
