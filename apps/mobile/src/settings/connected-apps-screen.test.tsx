import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  data: [] as unknown[],
  push: vi.fn(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useCallback: (fn: unknown) => fn,
    useState: (initial: unknown) => [initial, () => undefined],
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: 'Text',
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
  Linking: { openURL: vi.fn() },
}));
vi.mock('expo-router', () => ({ router: { push: mocks.push } }));
vi.mock('@/api', () => ({
  twringApi: () => undefined,
  apiErrorCopy: () => ({ message: '', retryable: false }),
}));
vi.mock('@/auth', () => ({ useAuth: () => ({ status: 'signed_in', email: 'a@example.com' }) }));
vi.mock('@/agents/connected-apps', () => import('../agents/connected-apps'));
vi.mock('@/agents/labels', () => ({ formatWhen: () => 'today' }));
vi.mock('@/agents/ai-app', () => ({ removeAiAppCopy: () => 'Remove?' }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/components/SettingsGroup', () => ({ SettingsGroup: 'SettingsGroup' }));
vi.mock('@/components/Sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/hooks/useNow', () => ({ useNow: () => new Date(0) }));
vi.mock('@/hooks/useResource', () => ({
  useResource: () => ({
    data: mocks.data,
    error: undefined,
    loading: false,
    refreshing: false,
    reload: vi.fn(),
  }),
}));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({}) }),
  usePalette: () => ({}),
}));

import ConnectedAppsScreen from '../app/settings/connected-apps';

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}
const addButtons = () =>
  elements(ConnectedAppsScreen()).filter(
    (element) => element.type === 'GhostButton' && element.props.label === 'Add an AI app',
  );

const app = {
  client_id: 'c1',
  name: 'Claude',
  blocked: false,
};

beforeEach(() => mocks.push.mockReset());

describe('Connected AI apps: Add an AI app', () => {
  it('is there with no apps, and opens the Connect steps', () => {
    mocks.data = [];
    const buttons = addButtons();
    expect(buttons).toHaveLength(1);
    (buttons[0].props.onPress as () => void)();
    expect(mocks.push).toHaveBeenCalledWith('/connect');
  });

  it('is there with apps connected too', () => {
    mocks.data = [app];
    expect(addButtons()).toHaveLength(1);
  });
});
