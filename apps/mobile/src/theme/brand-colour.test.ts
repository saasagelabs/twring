import { expect, it, vi } from 'vitest';

import { callPalette } from './tokens';

vi.mock('react-native', () => ({ Platform: { OS: 'android', select: () => undefined } }));
vi.mock('./fonts', () => ({ font: {} }));

// Owner rule (25 December 2026): backgrounds and layout may change, Twring's own colour never does.
it("keeps Twring's own colour", () => {
  expect(callPalette.accent).toBe('#19D6F2');
  expect(callPalette.bubbleOwn).toBe('#19D6F2');
  expect(callPalette.listening).toBe('#19D6F2');
  expect(callPalette.success).toBe('#19D6F2');
});
