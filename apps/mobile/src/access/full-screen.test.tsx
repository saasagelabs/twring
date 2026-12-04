import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const access: { status: string; email?: string; opensAt?: string } = {
    status: 'full',
    opensAt: '2026-11-30T00:00:00.000Z',
    email: 'alice@example.com',
  };
  return {
    state: [] as unknown[],
    cursor: 0,
    access,
    checkAccess: vi.fn(),
    recheckAccess: vi.fn(),
    useRecheckOnReturn: vi.fn(),
  };
});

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
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('expo-router', () => ({ router: { push: vi.fn() } }));
vi.mock('@/access/store', () => ({
  useAccess: () => mocks.access,
  formatOpensAt: () => '5:30 AM',
  checkAccess: mocks.checkAccess,
  recheckAccess: mocks.recheckAccess,
  useRecheckOnReturn: mocks.useRecheckOnReturn,
}));
vi.mock('@/auth', () => ({
  useAuth: () => ({ status: 'signed_in', email: 'alice@example.com' }),
  authController: () => ({ signOut: vi.fn() }),
}));
// The real module: the `@/` path only resolves inside the app bundle, so vitest maps it by this id.
vi.mock('@/access/full-copy', async () => import('./full-copy'));
vi.mock('@/components/Brand', () => ({ TwringLockup: 'TwringLockup' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Screen', () => ({ Screen: 'Screen' }));
vi.mock('@/components/TextButton', () => ({ TextButton: 'TextButton' }));
vi.mock('@/platform/haptics', () => ({ playCallFeedback: vi.fn() }));
vi.mock('@/theme/tokens', () => ({
  usePalette: () => ({ textPrimary: '#fff', textSecondary: '#aaa' }),
  space: { lg: 16 },
  type: { display: {}, body: {}, title: {} },
}));

import FullScreen from '../app/full';

function render(): ReactElement {
  mocks.cursor = 0;
  return FullScreen();
}

function elements(node: ReactNode): ReactElement[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<{ children?: ReactNode; footer?: ReactNode }>;
  return [
    element,
    ...Children.toArray(element.props.children).flatMap(elements),
    ...elements(element.props.footer),
  ];
}

function labelled(
  tree: ReactElement,
  label: string,
): ReactElement<{
  label: string;
  onPress?: () => void;
  disabled?: boolean;
  onChangeText?: (value: string) => void;
}> {
  const found = elements(tree).find(
    (element) => (element.props as { label?: string }).label === label,
  );
  if (!found) throw new Error(`missing ${label}`);
  return found as ReactElement<{
    label: string;
    onPress?: () => void;
    disabled?: boolean;
    onChangeText?: (value: string) => void;
  }>;
}

beforeEach(() => {
  mocks.state = [];
  mocks.access = {
    status: 'full',
    opensAt: '2026-11-30T00:00:00.000Z',
    email: 'alice@example.com',
  };
  mocks.checkAccess.mockReset();
  mocks.recheckAccess.mockReset();
  mocks.useRecheckOnReturn.mockReset();
});

describe('full screen', () => {
  it('says plainly when places open, with no invite code in sight', () => {
    const tree = render();
    const text = JSON.stringify(tree);
    expect(text).toContain('Twring is full for today');
    expect(text).toContain('New places open at 5:30 AM your time');
    expect(text).toContain('alice@example.com');
    expect(text).not.toMatch(/invite|waitlist|code/i);
    labelled(tree, 'Check again');
    labelled(tree, 'Sign out');
    labelled(tree, 'Privacy');
  });

  it('checks again on tap, once at a time, and whenever the app comes back', async () => {
    const tree = render();
    expect(mocks.useRecheckOnReturn).toHaveBeenCalled();
    let done: () => void = () => undefined;
    mocks.recheckAccess.mockReturnValue(new Promise<void>((resolve) => (done = resolve)));
    labelled(tree, 'Check again').props.onPress?.();
    expect(labelled(render(), 'Check again').props.disabled).toBe(true);
    labelled(render(), 'Check again').props.onPress?.();
    expect(mocks.recheckAccess).toHaveBeenCalledOnce();
    done();
    await vi.waitFor(() => expect(labelled(render(), 'Check again').props.disabled).toBe(false));
  });

  it('offers access retry when the check failed', () => {
    mocks.access = { status: 'error' };
    const tree = render();
    expect(JSON.stringify(tree)).toContain("Couldn't check your access");
    labelled(tree, 'Try again').props.onPress?.();
    expect(mocks.checkAccess).toHaveBeenCalledOnce();
  });
});
