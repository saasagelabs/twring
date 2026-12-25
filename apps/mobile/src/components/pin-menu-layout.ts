import { space } from '@/theme/tokens';

import { MENU_WIDTH } from './call/audio-menu-layout';

/** The gap between the pressed row and the menu. */
const GAP = 8;
/** One row and the menu's own padding (menu-surface.ts). */
const MENU_HEIGHT = 54 + 2 * 6;
/** The Agents page's side margin (Screen.tsx). */
const SIDE = 22;

export interface PinMenuLayout {
  side: 'below' | 'above';
  /** The box the menu sits in: at its top when below the row, at its bottom when above. */
  region: { top: number; height: number; right: number };
  width: number;
  /** The pressed row, which stays bright. */
  row: { top: number; height: number };
}

/** Where the menu of a pressed row goes: under it, or above it when there is no room below. */
export function pinMenuLayout({
  frame,
  row,
  top,
  fontScale,
}: {
  /** The Agents screen, which ends at the tab bar. */
  frame: { width: number; height: number };
  /** The pressed row, in the frame's coordinates. */
  row: { y: number; height: number };
  /** Where the scrolling list starts, under the page's fixed header. */
  top: number;
  fontScale: number;
}): PinMenuLayout {
  const first = top;
  const last = frame.height - space.sm;
  const within = (y: number) => Math.min(Math.max(y, first), last);
  const rowTop = within(row.y);
  const rowEnd = within(row.y + row.height);
  const need = MENU_HEIGHT * Math.min(Math.max(fontScale, 1), 2);
  const under = last - (rowEnd + GAP);
  const over = rowTop - GAP - first;
  const below = under >= need || under >= over;
  return {
    side: below ? 'below' : 'above',
    region: below
      ? { top: rowEnd + GAP, height: Math.max(under, 0), right: SIDE }
      : { top: first, height: Math.max(over, 0), right: SIDE },
    width: Math.min(
      frame.width - 2 * SIDE,
      Math.round(MENU_WIDTH * Math.min(Math.max(fontScale, 1), 1.5)),
    ),
    row: { top: rowTop, height: rowEnd - rowTop },
  };
}
