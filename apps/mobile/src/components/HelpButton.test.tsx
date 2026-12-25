import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Pressable: 'Pressable',
}));
vi.mock('@/theme/tokens', () => ({ usePalette: () => ({ surfaceRaised: 'raised' }) }));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));

import { HelpButton } from './HelpButton';

type Props = {
  children: ReactElement<{ name: string }>;
  style: (state: { pressed: boolean }) => object[];
  accessibilityLabel: string;
  onPress: () => void;
};

it('is a 48 pt help icon button labelled with the agent', () => {
  const onPress = vi.fn();
  const element = HelpButton({ name: 'Hermes', onPress }) as ReactElement<Props>;
  expect(element.props.children.props.name).toBe('help');
  expect(element.props.style({ pressed: false })).toContainEqual(
    expect.objectContaining({ width: 48, height: 48 }),
  );
  expect(element.props.accessibilityLabel).toBe('Help: Hermes is offline');
  element.props.onPress();
  expect(onPress).toHaveBeenCalledOnce();
});
