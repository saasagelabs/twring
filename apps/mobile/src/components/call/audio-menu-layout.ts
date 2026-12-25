import type { CallState } from '@twring/contracts';

import { space } from '@/theme/tokens';

export const MENU_WIDTH = 236;
/** The gap between the menu and the top of End. */
export const MENU_GAP = 14;
/** The controls row's own top and bottom padding (call.tsx uses it too). */
export const CONTROLS_PAD = 10;

export interface AudioMenuLayout {
  /** The box the menu grows up from: under the status bar, down to just above End. */
  region: { top: number; height: number; right: number };
  width: number;
  /** Where the real Audio button is, for the bright copy above the scrim. */
  button: { left: number; top: number; width: number };
}

/**
 * Where the audio menu goes, from the measured controls row and Audio slot (both in the call
 * screen's own coordinates). End is the tallest control, so its top is the row's top plus padding.
 */
export function audioMenuLayout({
  windowWidth,
  controls,
  slot,
  frame,
  fontScale,
}: {
  windowWidth: number;
  controls: { x: number; y: number };
  slot: { x: number; y: number; width: number };
  /** The call screen's own padding (status bar, cutouts and side margins). */
  frame: { paddingTop: number; paddingLeft: number; paddingRight: number };
  fontScale: number;
}): AudioMenuLayout {
  const top = frame.paddingTop + space.sm;
  const bottom = controls.y + CONTROLS_PAD - MENU_GAP;
  const room = windowWidth - frame.paddingLeft - frame.paddingRight;
  const scale = Math.min(Math.max(fontScale, 1), 1.5);
  return {
    region: { top, height: Math.max(0, bottom - top), right: frame.paddingRight },
    width: Math.min(room, Math.round(MENU_WIDTH * scale)),
    button: { left: controls.x + slot.x, top: controls.y + slot.y, width: slot.width },
  };
}

/**
 * Whether the audio menu may be open: only in a connected call with its button in place. An
 * approval needs the screen, and an ending call has no sound to move. Reconnecting keeps it.
 */
export function audioMenuAllowed({
  connected,
  measured,
  status,
  approval,
}: {
  connected: boolean;
  measured: boolean;
  status: CallState['status'];
  approval: boolean;
}): boolean {
  return connected && measured && status !== 'ENDING' && !approval;
}
