import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('./IconButton', () => ({ IconButton: 'IconButton' }));

import { HelpButton } from './HelpButton';

type Props = { icon: string; size: number; accessibilityLabel: string; onPress: () => void };

it('is a 48 pt help icon button labelled with the agent', () => {
  const onPress = vi.fn();
  const element = HelpButton({ name: 'Hermes', onPress }) as ReactElement<Props>;
  expect(element.type).toBe('IconButton');
  expect(element.props.icon).toBe('help');
  expect(element.props.size).toBe(48);
  expect(element.props.accessibilityLabel).toBe('Help: Hermes is offline');
  element.props.onPress();
  expect(onPress).toHaveBeenCalledOnce();
});
