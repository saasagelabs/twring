import type { ReactElement } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  giveConsent: vi.fn(() => Promise.resolve()),
  signOut: vi.fn(() => Promise.resolve()),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state)) mocks.state[slot] = initial;
      return [
        mocks.state[slot],
        (next: unknown) => {
          mocks.state[slot] = next;
        },
      ];
    },
  };
});
vi.mock('react-native', () => ({
  Linking: { openURL: vi.fn(() => Promise.resolve()) },
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('@/auth', () => ({
  useAuth: () => ({ status: 'signed_in', userId: 'user-a' }),
  authController: () => ({ signOut: mocks.signOut }),
}));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/consent/copy', () => import('./copy'));
vi.mock('@/consent/state', () => ({ giveConsent: mocks.giveConsent }));
vi.mock('@/onboarding/state', () => ({
  firstRunUser: (auth: { userId: string }) => auth.userId,
}));
vi.mock('@/privacy/policy-sections', () => ({ PRIVACY_POLICY_URL: 'https://example.com' }));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({}) }),
  usePalette: () => ({ textPrimary: 'p', textSecondary: 's' }),
}));

import ConsentScreen from '../app/consent';

type Props = Record<string, unknown> & { onPress?: () => void; label?: string };
function render(): ReactElement<Props> {
  mocks.cursor = 0;
  return ConsentScreen() as ReactElement<Props>;
}
function all(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Props>;
  const props = element.props;
  return [
    element,
    ...all(props.children),
    ...(props.footer !== undefined ? all(props.footer) : []),
  ];
}
const byLabel = (label: string) => all(render()).find((element) => element.props.label === label);
const texts = () =>
  all(render())
    .filter((element) => element.type === 'Text')
    .map((element) => element.props.children);

beforeEach(() => {
  mocks.state = [];
  mocks.giveConsent.mockClear();
  mocks.signOut.mockClear();
});

describe('consent screen', () => {
  it('shows the header first and every item in order', () => {
    const list = texts();
    expect(list[0]).toBe('Before you talk to your agent');
    expect(list.indexOf('Your voice')).toBeLessThan(list.indexOf('Your words and files'));
    expect(list.indexOf('Your words and files')).toBeLessThan(list.indexOf('The Twring guide'));
    expect(list.indexOf('The Twring guide')).toBeLessThan(list.indexOf("Twring's servers"));
    expect(list).toContain('Agents are AI, and the voices you hear are computer-made.');
  });
  it('"I agree" stores the answer for this account', () => {
    byLabel('I agree')?.props.onPress?.();
    expect(mocks.giveConsent).toHaveBeenCalledWith('user-a');
  });
  it('"Not now" shows the sign-out path', () => {
    expect(byLabel('Sign out')).toBeUndefined();
    byLabel('Not now')?.props.onPress?.();
    expect(texts()).toContain(
      'Twring needs this to make calls and send messages. You can sign out instead.',
    );
    byLabel('Sign out')?.props.onPress?.();
    expect(mocks.signOut).toHaveBeenCalled();
    expect(mocks.giveConsent).not.toHaveBeenCalled();
  });
});
