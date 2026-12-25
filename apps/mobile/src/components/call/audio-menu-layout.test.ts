import { expect, it, vi } from 'vitest';

vi.mock('@/theme/tokens', () => ({ space: { sm: 8 } }));

import { audioMenuAllowed, audioMenuLayout, MENU_WIDTH } from './audio-menu-layout';

const phone = {
  windowWidth: 390,
  controls: { x: 24, y: 640 },
  slot: { x: 260, y: 22, width: 72 },
  frame: { paddingTop: 47, paddingLeft: 24, paddingRight: 24 },
  fontScale: 1,
};

it('ends just above End and starts under the status bar', () => {
  const { region } = audioMenuLayout(phone);
  expect(region.top).toBe(55);
  // End starts at 650 in this row.
  expect(region.top + region.height).toBe(636);
});

it('lies on the content edge, clear of a cutout on the right', () => {
  expect(audioMenuLayout(phone).region.right).toBe(24);
  expect(
    audioMenuLayout({ ...phone, frame: { ...phone.frame, paddingRight: 54 } }).region.right,
  ).toBe(54);
});

it('widens with large text but never past the screen', () => {
  expect(audioMenuLayout(phone).width).toBe(MENU_WIDTH);
  expect(audioMenuLayout({ ...phone, fontScale: 0.85 }).width).toBe(MENU_WIDTH);
  expect(audioMenuLayout({ ...phone, fontScale: 1.3 }).width).toBeGreaterThan(MENU_WIDTH);
  expect(audioMenuLayout({ ...phone, windowWidth: 320, fontScale: 3 }).width).toBe(272);
});

it('never has a negative height on a tiny window', () => {
  expect(audioMenuLayout({ ...phone, controls: { x: 24, y: 40 } }).region.height).toBe(0);
});

it('puts the bright Audio button exactly over the real one', () => {
  expect(audioMenuLayout(phone).button).toEqual({ left: 284, top: 662, width: 72 });
});

it('may be open only in a connected, measured call with nothing over it', () => {
  const open = { connected: true, measured: true, status: 'LISTENING', approval: false } as const;
  expect(audioMenuAllowed(open)).toBe(true);
  expect(audioMenuAllowed({ ...open, status: 'RECONNECTING' })).toBe(true);
  expect(audioMenuAllowed({ ...open, status: 'ENDING' })).toBe(false);
  expect(audioMenuAllowed({ ...open, approval: true })).toBe(false);
  expect(audioMenuAllowed({ ...open, connected: false })).toBe(false);
  expect(audioMenuAllowed({ ...open, measured: false })).toBe(false);
});
