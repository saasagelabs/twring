import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

const open = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
}));
vi.mock('@/call/call-screen', () => ({ openCallScreen: open }));
vi.mock('@/components/StatusDot', () => ({ StatusDot: 'StatusDot' }));
vi.mock('@/hooks/useNow', () => ({ useNow: () => new Date(61_000) }));
vi.mock('@/theme/tokens', () => ({
  radius: {},
  space: {},
  type: {},
  usePalette: () => ({ accent: 'accent', accentTintStrong: 'tint' }),
}));

import { OnCallChip } from './OnCallChip';

it('goes back to the call screen, naming no agent of its own', () => {
  const chip = OnCallChip({ startedAt: 1_000 }) as ReactElement<{
    accessibilityLabel: string;
    onPress: () => void;
  }>;
  expect(chip.props.accessibilityLabel).toBe('Return to call, 1:00');
  chip.props.onPress();
  expect(open.mock.calls).toEqual([[]]);
});
