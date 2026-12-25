import type * as React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const timing = vi.fn();
const values: { set: number[]; initial: number }[] = [];
let effect: (() => (() => void) | undefined) | undefined;
let reduced = false;

vi.mock('react-native', () => {
  class Value {
    record: { set: number[]; initial: number };
    constructor(initial: number) {
      this.record = { set: [], initial };
      values.push(this.record);
    }
    setValue(to: number) {
      this.record.set.push(to);
    }
  }
  return {
    StyleSheet: { create: (styles: unknown) => styles },
    Pressable: 'Pressable',
    Easing: { out: (f: unknown) => f, quad: 'quad' },
    Animated: {
      View: 'AnimatedView',
      Value,
      timing: (value: unknown, config: unknown) => {
        timing(value, config);
        return { start: vi.fn(), stop: vi.fn() };
      },
    },
  };
});
vi.mock('react-native-reanimated', () => ({ useReducedMotion: () => reduced }));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof React>()),
  useState: (init: () => unknown) => [init()],
  useEffect: (run: () => (() => void) | undefined) => {
    effect = run;
  },
}));
vi.mock('@/theme/tokens', () => ({
  glow: {},
  radius: { pill: 0 },
  callPalette: { textPrimary: 'p' },
  usePalette: () => ({ accent: 'a', toggleOff: 'b', toggleKnobOff: 'w', toggleKnobOn: 'k' }),
}));

import { KNOB_TRAVEL, Toggle } from './Toggle';

beforeEach(() => {
  timing.mockClear();
  values.length = 0;
  reduced = false;
});

it('slides the knob with a native-driver transform, not a layout prop', () => {
  Toggle({ value: true, onValueChange: () => undefined, accessibilityLabel: 'x' });
  effect?.();
  expect(timing).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ toValue: KNOB_TRAVEL, useNativeDriver: true }),
  );
});

it('starts where the value is, so a switch that opens on does not slide in', () => {
  Toggle({ value: true, onValueChange: () => undefined, accessibilityLabel: 'x' });
  expect(values[0]?.initial).toBe(KNOB_TRAVEL);
});

it('jumps without sliding when reduced motion is on', () => {
  reduced = true;
  Toggle({ value: false, onValueChange: () => undefined, accessibilityLabel: 'x' });
  effect?.();
  expect(timing).not.toHaveBeenCalled();
  expect(values[0]?.set).toEqual([0]);
});
