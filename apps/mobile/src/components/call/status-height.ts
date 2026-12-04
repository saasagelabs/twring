/**
 * Lines a call status line may use. One at normal text sizes, so a long status is cut short and
 * nothing below it moves; two at large text sizes, where one line would hide what it says.
 */
export function statusLineCount(fontScale: number): 1 | 2 {
  return fontScale > 1.3 ? 2 : 1;
}

/**
 * The height reserved for a call status line: exactly the lines it may use, scaled with the system
 * font scale, so the text never grows past the room kept for it and nothing below it jumps.
 */
export function statusLineMinHeight(fontSize: number, fontScale: number): number {
  return Math.ceil(fontSize * 1.3 * Math.max(1, fontScale) * statusLineCount(fontScale));
}
