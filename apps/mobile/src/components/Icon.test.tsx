import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native-svg', () => ({
  default: 'Svg',
  Svg: 'Svg',
  Path: 'Path',
  Circle: 'Circle',
  Line: 'Line',
  Polyline: 'Polyline',
  Rect: 'Rect',
}));

vi.mock('@/theme/tokens', () => ({ callPalette: { textPrimary: 'text', background: 'bg' } }));

import { Icon, iconNames } from './Icon';

const drawn = (node: ReactNode): number =>
  Children.toArray(node).reduce<number>((count, child) => {
    if (!isValidElement(child)) return count;
    const el = child as ReactElement<{ children?: ReactNode }>;
    return (
      count + (typeof el.type === 'string' && el.type !== 'Svg' ? 1 : 0) + drawn(el.props.children)
    );
  }, 0);

it('has the redesign icons', () => {
  for (const name of [
    'trash',
    'warning',
    'refresh',
    'more',
    'bell',
    'battery',
    'lock',
    'moon',
    'help',
  ] as const) {
    expect(iconNames).toContain(name);
  }
});

it('draws something for every icon name', () => {
  for (const name of iconNames) {
    const svg = Icon({ name }) as ReactElement<{ children?: ReactNode }>;
    expect(drawn(svg.props.children), name).toBeGreaterThan(0);
  }
});
