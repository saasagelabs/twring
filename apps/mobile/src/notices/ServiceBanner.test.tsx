import type * as ReactModule from 'react';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useState: (initial: unknown) => [initial, () => undefined],
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/settings/open-legal', () => ({ openLegal: vi.fn() }));
vi.mock('@/theme/tokens', () => ({
  radius: new Proxy({}, { get: () => 8 }),
  space: new Proxy({}, { get: () => 8 }),
  type: { caption: {} },
  usePalette: () => new Proxy({}, { get: () => '#000' }),
}));

type Props = { children?: ReactNode; numberOfLines?: number; accessibilityLabel?: string };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}

describe('ServiceBanner', () => {
  it('a 280-character notice is held to a few lines so the Call buttons stay on the first screen', async () => {
    const { ServiceBanner, SERVICE_BANNER_MAX_LINES } = await import('./ServiceBanner');
    const text = 'a'.repeat(280);
    const tree = elements(
      ServiceBanner({
        notice: { id: 'long', text, url: 'https://twring.com/pricing' },
        onDismiss: () => undefined,
      }),
    );
    const body = tree.find((e) => e.type === 'Text' && e.props.children === text);
    expect(SERVICE_BANNER_MAX_LINES).toBeLessThanOrEqual(3);
    expect(body?.props.numberOfLines).toBe(SERVICE_BANNER_MAX_LINES);
    expect(body?.props.accessibilityLabel).toBe(text);
  });
});
