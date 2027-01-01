import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: 'View',
  Text: 'Text',
  Image: 'Image',
  Pressable: 'Pressable',
}));
vi.mock('../../../assets/images/twring-logo.png', () => ({ default: 1 }));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  cutEdge: '',
  radius: { card: 18 },
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({ surface: '#111', border: '#222', accent: '#0ff', accentTint: '#033' }),
}));

import { FromTwringCard } from './FromTwringCard';

type Card = ReactElement<{
  accessibilityLabel: string;
  onLongPress: () => void;
  onAccessibilityAction: (event: { nativeEvent: { actionName: string } }) => void;
  style: { backgroundColor?: string }[];
}>;
const card = (props: Partial<Parameters<typeof FromTwringCard>[0]>) => {
  const view = FromTwringCard({
    text: 'From Twring, after your call. Still to do:\n- One\n- Two',
    name: 'Hermes',
    time: '22:56',
    ...props,
  }) as ReactElement<{ children: ReactNode }>;
  return Children.toArray(view.props.children).filter(isValidElement)[0] as Card;
};

it('says who asked for what, as one thing for a screen reader', () => {
  expect(card({}).props.accessibilityLabel).toBe(
    'From Twring, 22:56: Asked Hermes to start your 2 jobs',
  );
});

it('opens the message menu, also for a screen reader', () => {
  const onLongPress = vi.fn();
  const onAction = vi.fn();
  const { props } = card({ onLongPress, onAction });
  props.onLongPress();
  props.onAccessibilityAction({ nativeEvent: { actionName: 'copy' } });
  expect(onLongPress).toHaveBeenCalledOnce();
  expect(onAction).toHaveBeenCalledWith('copy');
});

it('is tinted when the chat jumps to it', () => {
  expect(card({ highlighted: true }).props.style[1].backgroundColor).toBe('#033');
});
