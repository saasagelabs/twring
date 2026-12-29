/** If iOS never reports that the sheet is gone, the next screen opens after this long anyway. */
export const SHEET_GONE_FALLBACK_MS = 700;

/**
 * Opens a second screen once the menu it was chosen from is gone. iOS drops a modal presented
 * while another is still closing; Android can show it at once.
 */
export function afterSheet(platform: string): {
  /** `sheetOpen` is false when a screen reader action ran without the menu. */
  open(next: () => void, sheetOpen: boolean): void;
  /** The sheet's `onDismiss`. */
  dismissed(): void;
  /** The screen went away: nothing opens any more. */
  cancel(): void;
} {
  let held: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const take = () => {
    clearTimeout(timer);
    const next = held;
    held = undefined;
    next?.();
  };
  return {
    open(next, sheetOpen) {
      clearTimeout(timer);
      held = next;
      if (platform !== 'ios' || !sheetOpen) take();
      else timer = setTimeout(take, SHEET_GONE_FALLBACK_MS);
    },
    dismissed: take,
    cancel() {
      clearTimeout(timer);
      held = undefined;
    },
  };
}
