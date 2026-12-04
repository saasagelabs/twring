import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s },
  View: 'View',
  Text: 'Text',
}));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/theme/fonts', () => ({ font: { mono: 'mono' } }));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({}) }),
  usePalette: () => ({}),
}));

import { Stepper, stepClock } from './TimePickerSheet';

it('steps hours and wraps around midnight', () => {
  expect(stepClock('22:30', 'hour', 1)).toBe('23:30');
  expect(stepClock('23:30', 'hour', 1)).toBe('00:30');
  expect(stepClock('00:15', 'hour', -1)).toBe('23:15');
});

it('steps minutes by five and carries into the hour', () => {
  expect(stepClock('07:00', 'minute', 1)).toBe('07:05');
  expect(stepClock('07:55', 'minute', 1)).toBe('08:00');
  expect(stepClock('00:00', 'minute', -1)).toBe('23:55');
});

it('exposes each column as one adjustable element that announces its value', () => {
  const onStep = vi.fn();
  const el = Stepper({ unit: 'hour', value: '22', onStep }) as unknown as {
    props: {
      accessibilityRole: string;
      accessibilityValue: { text: string };
      onAccessibilityAction: (e: { nativeEvent: { actionName: string } }) => void;
    };
  };
  expect(el.props.accessibilityRole).toBe('adjustable');
  expect(el.props.accessibilityValue).toEqual({ text: '22' });
  el.props.onAccessibilityAction({ nativeEvent: { actionName: 'increment' } });
  el.props.onAccessibilityAction({ nativeEvent: { actionName: 'decrement' } });
  expect(onStep.mock.calls).toEqual([[1], [-1]]);
});
