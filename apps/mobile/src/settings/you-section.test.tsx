import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SettingsGroupSpec } from './groups';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  signOut: vi.fn(),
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
vi.mock('@/api', () => ({}));
vi.mock('@/auth', () => ({ authController: () => ({ signOut: mocks.signOut }) }));
vi.mock('@/components/ConfirmSheet', () => ({ ConfirmSheet: 'ConfirmSheet' }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/SettingsGroup', () => ({
  SettingsGroup: 'SettingsGroup',
  SettingsRow: 'SettingsRow',
}));

import { YouSection } from './sections/YouSection';

type Props = {
  label?: string;
  value?: string;
  title?: string;
  visible?: boolean;
  children?: ReactNode;
  onPress?: () => void;
  onConfirm?: () => void;
  onCancel?: () => void;
};
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}

const group: SettingsGroupSpec = { id: 'you', title: 'You', rows: ['signed-in-as', 'sign-out'] };
function render() {
  mocks.cursor = 0;
  return YouSection({ group, account: 'a@example.com' }) as ReactElement<Props>;
}
const find = (label: string) => elements(render()).find((e) => e.props.label === label);
const signOutSheet = () => elements(render()).find((e) => e.type === 'ConfirmSheet');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  mocks.state = [];
  mocks.signOut.mockReset();
  mocks.signOut.mockResolvedValue(undefined);
});

describe('You', () => {
  it('shows who is signed in, and that signing out ends any call', () => {
    expect(find('Signed in as')?.props.value).toBe('a@example.com');
    expect(find('Sign out')?.props.value).toBe('Ends any call in progress');
  });

  it('Sign out opens the sheet; Cancel signs nobody out', () => {
    find('Sign out')?.props.onPress?.();
    expect(signOutSheet()?.props.visible).toBe(true);
    signOutSheet()?.props.onCancel?.();
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(signOutSheet()?.props.visible).toBe(false);
  });

  it('confirming signs out once', async () => {
    find('Sign out')?.props.onPress?.();
    signOutSheet()?.props.onConfirm?.();
    await flush();
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
  });

  it('a failed sign out shows an error under the row', async () => {
    mocks.signOut.mockRejectedValue(new Error('offline'));
    find('Sign out')?.props.onPress?.();
    signOutSheet()?.props.onConfirm?.();
    await flush();
    expect(elements(render()).some((e) => e.type === 'ErrorNotice')).toBe(true);
  });
});
