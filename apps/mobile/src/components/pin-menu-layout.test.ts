import { expect, it, vi } from 'vitest';

vi.mock('@/theme/tokens', () => ({ space: { sm: 8 } }));

import { pinMenuLayout } from './pin-menu-layout';

const phone = {
  frame: { width: 390, height: 760 },
  row: { y: 200, height: 84 },
  top: 55,
  fontScale: 1,
};

it('opens under the pressed row, which stays bright', () => {
  expect(pinMenuLayout(phone)).toEqual({
    side: 'below',
    region: { top: 292, height: 460, right: 22 },
    width: 236,
    row: { top: 200, height: 84 },
  });
});

it('opens above a row near the tab bar, ending just over it', () => {
  const { side, region } = pinMenuLayout({ ...phone, row: { y: 640, height: 84 } });
  expect(side).toBe('above');
  expect(region.top + region.height).toBe(632);
});

it('keeps a half scrolled row and its menu on the screen', () => {
  const up = pinMenuLayout({ ...phone, row: { y: 10, height: 84 } });
  expect(up.row).toEqual({ top: 55, height: 39 });
  expect(up.region.top).toBe(102);
  const down = pinMenuLayout({ ...phone, row: { y: 720, height: 84 } });
  expect(down.row).toEqual({ top: 720, height: 32 });
  expect(down.side).toBe('above');
});

it('leaves room for large text and never gets wider than the page', () => {
  const row = { y: 560, height: 100 };
  expect(pinMenuLayout({ ...phone, row }).side).toBe('below');
  expect(pinMenuLayout({ ...phone, row, fontScale: 2 })).toMatchObject({
    side: 'above',
    width: 346,
  });
});
