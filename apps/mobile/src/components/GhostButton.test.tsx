import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  Text: 'Text',
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({}),
  radius: { pill: 1 },
  space: {},
  type: { rowLabel: { fontSize: 16 } },
}));

import { GhostButton } from './GhostButton';

describe('GhostButton', () => {
  it('grows with large text instead of clipping', () => {
    const element = GhostButton({ label: 'Open', onPress: () => undefined });
    const style = (element.props as { style: (s: { pressed: boolean }) => object[] }).style({
      pressed: false,
    });
    const button = style[0] as Record<string, unknown>;
    expect(button.minHeight).toBe(50);
    expect(button.height).toBeUndefined();
  });
});
