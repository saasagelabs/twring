import type { ReactElement } from 'react';
import type * as ReactModule from 'react';
import { expect, it, vi } from 'vitest';

const announce = vi.hoisted(() => vi.fn());
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useEffect: (effect: () => void) => effect(),
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: announce },
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({ type: {}, usePalette: () => ({}) }));

import { HearingLine } from './HearingLine';

it('says the language aloud, and one full-size tap says it is wrong', () => {
  const onWrong = vi.fn();
  const line: ReactElement<{
    accessibilityLabel: string;
    onPress: () => void;
    style: (state: { pressed: boolean }) => { minHeight?: number }[];
  }> = HearingLine({ language: 'Tamil', onWrong });
  expect(announce).toHaveBeenCalledExactlyOnceWith('Hearing you in Tamil.');
  expect(line.props.accessibilityLabel).toBe('Hearing you in Tamil. Not right?');
  expect(line.props.style({ pressed: false })[0].minHeight).toBe(48);
  line.props.onPress();
  expect(onWrong).toHaveBeenCalledOnce();
});
