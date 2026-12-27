import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SettingsGroupSpec } from './groups';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  signOut: vi.fn(),
  push: vi.fn(),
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
vi.mock('expo-router', () => ({ router: { push: mocks.push } }));
vi.mock('@/auth', () => ({ authController: () => ({ signOut: mocks.signOut }) }));
vi.mock('@/components/ConfirmSheet', () => ({ ConfirmSheet: 'ConfirmSheet' }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/SettingsGroup', () => ({
  SettingsGroup: 'SettingsGroup',
  SettingsRow: 'SettingsRow',
}));

vi.mock('./sections/TwringIdRow', () => ({ TwringIdRow: 'TwringIdRow' }));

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
  it('shows the username, or asks for one, and the Twring ID', () => {
    const rows = (username: string | null) => {
      mocks.cursor = 0;
      return elements(
        YouSection({
          group: { ...group, rows: ['signed-in-as', 'username', 'twring-id', 'sign-out'] },
          account: 'a@example.com',
          identity: {
            twring_id: 'TW-7K4M-9XQ2',
            username,
            username_change_at: null,
            username_correction_until: null,
          },
        }),
      );
    };
    const row = (username: string | null) =>
      rows(username).find((e) => e.props.label === 'Username');
    expect(row(null)?.props.value).toBe('Choose one');
    expect(row('rish')?.props.value).toBe('@rish');
    row(null)?.props.onPress?.();
    expect(mocks.push).toHaveBeenCalledWith('/settings/username');
    expect(rows(null).find((e) => (e.type as unknown) === 'TwringIdRow')?.props).toMatchObject({
      id: 'TW-7K4M-9XQ2',
    });
    expect(find('Username')).toBeUndefined();
  });

  it('with paid plans on, a Plan row shows the minutes left and opens the plan screen', () => {
    mocks.cursor = 0;
    const tree = YouSection({
      group: { ...group, rows: ['signed-in-as', 'plan', 'sign-out'] },
      account: 'a@example.com',
      plan: {
        billing: 'on',
        id: 'plus',
        period_seconds_allowed: 7200,
        period_seconds_used: 0,
        period_resets_at: null,
        day_seconds_allowed: null,
        day_seconds_used: 0,
        topup_seconds: 0,
        seconds_left: 7200,
        offering: 'default',
        can_buy_topup: true,
        paywall: true,
        storage_bytes_allowed: 1_000_000_000,
        trial_available: false,
      },
    }) as ReactElement<Props>;
    const row = elements(tree).find((e) => e.props.label === 'Plan: Plus');
    expect(row?.props.value).toBe('120 of 120 voice minutes left.');
    row?.props.onPress?.();
    expect(mocks.push).toHaveBeenCalledWith('/plan');
  });

  it('without paid plans there is no Plan row', () => {
    expect(elements(render()).some((e) => e.props.label?.startsWith('Plan'))).toBe(false);
  });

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
