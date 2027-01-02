import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  StyleSheet: { create: (value: unknown) => value },
}));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/theme/tokens', () => ({ callPalette: {} }));

import { WordsSwitch } from './WordsSwitch';

type Props = Record<string, unknown> & {
  onPress: () => void;
  children: ReactElement<{ name: string }>;
};

it('is a switch that says and shows whether the words are on', () => {
  const onToggle = vi.fn();
  const draw = (on: boolean) => WordsSwitch({ on, onToggle }) as ReactElement<Props>;
  expect(draw(true).props).toMatchObject({
    accessibilityRole: 'switch',
    accessibilityLabel: 'Words on screen',
    accessibilityState: { checked: true },
  });
  expect(draw(true).props.children.props.name).toBe('words');
  expect(draw(false).props.accessibilityState).toEqual({ checked: false });
  expect(draw(false).props.children.props.name).toBe('wordsOff');
  draw(false).props.onPress();
  expect(onToggle).toHaveBeenCalledOnce();
});
