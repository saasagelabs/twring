import { expect, it } from 'vitest';

import { statusLineCount, statusLineMinHeight } from './status-height';

it('reserves one line at normal size and two lines at large text', () => {
  expect(statusLineMinHeight(19, 1)).toBe(25);
  expect(statusLineMinHeight(19, 2)).toBe(Math.ceil(19 * 1.3 * 2 * 2));
  expect(statusLineMinHeight(13, 2)).toBeGreaterThan(statusLineMinHeight(13, 1) * 2);
});

it('never shrinks below one line for a small font scale', () => {
  expect(statusLineMinHeight(13, 0.8)).toBe(statusLineMinHeight(13, 1));
});

it('lets the line wrap only where two lines of room are reserved', () => {
  for (const scale of [0.85, 1, 1.15, 1.3, 1.31, 1.5, 2]) {
    const lines = statusLineCount(scale);
    expect(statusLineMinHeight(19, scale)).toBe(Math.ceil(19 * 1.3 * Math.max(1, scale) * lines));
  }
  expect(statusLineCount(1)).toBe(1);
  expect(statusLineCount(1.3)).toBe(1);
  expect(statusLineCount(2)).toBe(2);
});
