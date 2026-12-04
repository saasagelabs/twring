import { isValidElement, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('expo-router', () => ({ Redirect: 'Redirect' }));
const stub = vi.hoisted(
  () => () =>
    new Proxy(
      {},
      {
        get: (_target, key) =>
          key === 'iconNames' ? [] : typeof key === 'string' && key !== 'then' ? 'Stub' : undefined,
      },
    ),
);
vi.mock('@/components/Avatar', stub);
vi.mock('@/components/Brand', stub);
vi.mock('@/components/CallControl', stub);
vi.mock('@/components/CallPill', stub);
vi.mock('@/components/ConnectionPill', stub);
vi.mock('@/components/GhostButton', stub);
vi.mock('@/components/Icon', stub);
vi.mock('@/components/IconButton', stub);
vi.mock('@/components/MiniWave', stub);
vi.mock('@/components/PrimaryButton', stub);
vi.mock('@/components/Screen', stub);
vi.mock('@/components/Sheet', stub);
vi.mock('@/components/Skeleton', stub);
vi.mock('@/components/StatusDot', stub);
vi.mock('@/components/StatusPill', stub);
vi.mock('@/components/Toggle', stub);
vi.mock('@/components/Waveform', stub);
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({}),
  type: new Proxy({}, { get: () => ({ fontSize: 1 }) }),
  callPalette: new Proxy({}, { get: () => '#000' }),
}));

vi.stubGlobal('__DEV__', false);

import DevComponentsRoute from '../app/dev-components';

describe('the component gallery route', () => {
  it('sends a production build home instead of showing the gallery', () => {
    const out = DevComponentsRoute();
    expect(isValidElement(out)).toBe(true);
    const element = out as ReactElement<{ href: string }>;
    expect(element.type).toBe('Redirect');
    expect(element.props.href).toBe('/');
  });
});
