import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  supported: true,
  push: vi.fn(),
  start: vi.fn(),
  api: {
    ringSettings: vi.fn(),
    updateRingSettings: vi.fn(),
  },
  saved: ((): unknown => undefined)(),
  keep: vi.fn(),
  rows: [] as unknown[],
  read: true,
  testState: ((): unknown => ({ kind: 'idle' }))(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    // Effects run right after the render that scheduled them.
    useEffect: (effect: () => void) => effect(),
    useRef: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state)) mocks.state[slot] = { current: initial };
      return mocks.state[slot];
    },
    useState: (initial: unknown) => {
      const slot = mocks.cursor++;
      if (!(slot in mocks.state))
        mocks.state[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      return [
        mocks.state[slot],
        (next: unknown) => {
          mocks.state[slot] =
            typeof next === 'function'
              ? (next as (v: unknown) => unknown)(mocks.state[slot])
              : next;
        },
      ];
    },
  };
});
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: 'Text',
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('expo-router', () => ({ router: { push: mocks.push } }));
vi.mock('@/api', () => ({
  apiErrorCopy: () => ({ message: '', retryable: false }),
  twringApi: () => mocks.api,
}));
vi.mock('@/components/Choice', () => ({ Choice: 'Choice' }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }));
vi.mock('@/components/NoticeLine', () => ({ NoticeLine: 'NoticeLine' }));
vi.mock('@/components/SettingsGroup', () => ({
  SettingsGroup: 'SettingsGroup',
  SettingsRow: 'SettingsRow',
}));
vi.mock('@/components/Sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/TimePickerSheet', () => ({ TimePickerSheet: 'TimePickerSheet' }));
vi.mock('@/components/Toggle', () => ({ Toggle: 'Toggle' }));
vi.mock('@/components/UnavailableRow', () => ({ UnavailableRow: 'UnavailableRow' }));
vi.mock('@/hooks/foreground', () => ({ useFocusRefresh: () => undefined }));
vi.mock('@/platform/ring', () => ({
  ringPlatform: {
    get supported() {
      return mocks.supported;
    },
  },
}));
vi.mock('@/ring/readiness', () => import('../ring/readiness'));
vi.mock('@/ring/test-ring', () => import('../ring/test-ring'));
vi.mock('@/ring/use-readiness', () => ({
  useReadiness: () => ({
    rows: mocks.rows,
    read: mocks.read,
    refresh: vi.fn(),
    fix: vi.fn(),
  }),
}));
vi.mock('@/ring/use-test-ring', () => ({
  useTestRing: () => ({ state: mocks.testState, start: mocks.start }),
}));
vi.mock('@/ring/settings', () => import('../ring/settings'));
vi.mock('@/saved/screens', () => ({
  savedScreens: { peek: () => mocks.saved, saver: () => mocks.keep },
}));
vi.mock('@/theme/tokens', () => ({
  space: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({}) }),
  usePalette: () => ({}),
}));

import { formFromSettings } from '../ring/settings';
import { RingSettings } from './RingSettings';

type Props = Record<string, unknown> & { children?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...Children.toArray(element.props.children).flatMap(elements)];
}
function render(options: { footer?: ReactNode } = {}) {
  mocks.cursor = 0;
  return RingSettings({ chatsAvailable: false, ...options }) as ReactElement<Props> | null;
}
const rowLabels = () =>
  elements(render())
    .filter((element) => element.type === 'SettingsRow')
    .map((element) => element.props.label);
const row = (label: string) =>
  elements(render()).find(
    (element) => element.type === 'SettingsRow' && element.props.label === label,
  );

const needed = (done: boolean) => ({ done, optional: false });

beforeEach(() => {
  mocks.state = [];
  mocks.saved = undefined;
  mocks.keep.mockReset();
  mocks.supported = true;
  mocks.push.mockReset();
  mocks.start.mockReset();
  mocks.read = true;
  mocks.rows = [needed(true), needed(true)];
  mocks.api.ringSettings.mockReset();
  mocks.api.ringSettings.mockReturnValue(new Promise(() => undefined));
  mocks.api.updateRingSettings.mockReset();
  mocks.testState = { kind: 'idle' };
});

describe('Calls rows', () => {
  it('starts with Ready to ring then Send me a test ring', () => {
    expect(rowLabels()).toEqual(['Ready to ring', 'Send me a test ring']);
  });

  it('Ready to ring says All set, or how many things to fix, and opens the checklist', () => {
    expect(row('Ready to ring')!.props.value).toBe('All set');
    mocks.rows = [needed(false), needed(true), needed(false)];
    expect(row('Ready to ring')!.props.value).toBe('2 things to fix');
    (row('Ready to ring')!.props.onPress as () => void)();
    expect(mocks.push).toHaveBeenCalledWith('/settings/ready');
  });

  it('has none of the old ad-hoc permission rows', () => {
    mocks.rows = [needed(false)];
    const json = JSON.stringify(render());
    expect(json).not.toContain('Notifications are off');
    expect(json).not.toContain('Full-screen calls are off');
    expect(json).not.toContain('Let agents ring me');
  });

  it('the test ring sends once, and a tap while sending is ignored', () => {
    (row('Send me a test ring')!.props.onPress as () => void)();
    expect(mocks.start).toHaveBeenCalledTimes(1);
    mocks.testState = { kind: 'sending' };
    expect(row('Send me a test ring')!.props.value).toBe('Sending…');
    (row('Send me a test ring')!.props.onPress as () => void)();
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('shows the test ring result as a neutral notice under the row', () => {
    mocks.testState = { kind: 'sent', hint: false };
    const notice = elements(render()).find((element) => element.type === 'NoticeLine');
    expect(notice?.props.tone).toBe('info');
    expect(notice?.props.text).toEqual(expect.any(String));
  });

  it('hides both ring rows where this phone cannot ring', () => {
    mocks.supported = false;
    expect(rowLabels()).toEqual([]);
  });

  it('keeps the footer, Todays calling, last', () => {
    const footer = createElement('Footer');
    const children = (render({ footer })!.props.children as ReactNode[]).filter(Boolean);
    expect(children[children.length - 1]).toBe(footer);
  });
});

describe('Ready to ring value', () => {
  it('shows no value until the permissions were read', () => {
    mocks.read = false;
    mocks.rows = [needed(false)];
    expect(row('Ready to ring')!.props.value).toBeUndefined();
  });
});

// Hook slots in RingSettings, in order: load, form, saveError, resultSheet, invalid, picking, pending.
const LOADED = {
  dnd: false,
  quiet_hours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' },
};
function seed(extra: Record<number, unknown> = {}) {
  mocks.state[0] = { state: 'loaded', settings: LOADED };
  mocks.state[1] = formFromSettings(LOADED);
  Object.assign(mocks.state, extra);
  // The save run reads the settings the form was filled from.
  mocks.state[9] = { current: LOADED };
}
const switchFor = (label: string) =>
  elements(render()).find(
    (element) => element.props.label === label && 'onChange' in element.props,
  )!;
const picker = () => elements(render()).find((element) => element.type === 'TimePickerSheet')!;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('Quiet hours picker', () => {
  it('refuses an end equal to the start: nothing is saved and the row says why', async () => {
    seed({ 5: 'end' });
    render();
    (picker().props.onPick as (value: string) => void)('22:00');
    await settle();
    expect(mocks.api.updateRingSettings).not.toHaveBeenCalled();
    expect(JSON.stringify(render())).toContain('Quiet hours need different start and end times.');
  });

  it('saves an overnight range, 22:00 to 07:00', async () => {
    seed({ 5: 'start' });
    mocks.api.updateRingSettings.mockResolvedValue(LOADED);
    render();
    (picker().props.onPick as (value: string) => void)('23:00');
    await settle();
    expect(mocks.api.updateRingSettings).toHaveBeenCalledTimes(1);
    expect(mocks.api.updateRingSettings.mock.calls[0][0]).toMatchObject({
      quiet_hours: { start: '23:00', end: '07:00' },
    });
  });

  it('forgets a refused pick when the picker opens again', () => {
    seed({ 5: 'end' });
    render();
    (picker().props.onPick as (value: string) => void)('22:00');
    expect(JSON.stringify(render())).toContain('different start and end');
    (row('Starts')!.props.onPress as () => void)();
    expect(JSON.stringify(render())).not.toContain('different start and end');
  });
});

describe('failed saves and retries', () => {
  it('a failed Do not disturb save puts the switch back', async () => {
    seed();
    mocks.api.updateRingSettings.mockRejectedValue(new Error('offline'));
    render();
    (switchFor('Do not disturb').props.onChange as (value: boolean) => void)(true);
    expect(switchFor('Do not disturb').props.value).toBe(true);
    await settle();
    expect(switchFor('Do not disturb').props.value).toBe(false);
  });

  it('Try again on the Call settings row asks the server again', () => {
    mocks.state[0] = { state: 'failed', error: { message: 'x', retryable: true } };
    const retry = elements(render()).find((element) => element.type === 'UnavailableRow')!;
    expect(retry.props.label).toBe('Call settings');
    mocks.api.ringSettings.mockClear();
    (retry.props.onRetry as () => void)();
    expect(mocks.api.ringSettings).toHaveBeenCalledTimes(1);
  });
});

describe('settings from last time', () => {
  const saved = { ...LOADED, dnd: false };

  it('shows the switches on the first frame, with no spinner', () => {
    mocks.saved = saved;
    const tree = elements(render());
    expect(tree.some((element) => element.type === 'ActivityIndicator')).toBe(false);
    expect(switchFor('Quiet hours').props.value).toBe(true);
  });

  it('saves an early change on top of what the server holds now', async () => {
    mocks.saved = saved;
    // Quiet hours were turned off on another phone since.
    const now = { ...LOADED, quiet_hours: { ...LOADED.quiet_hours, enabled: false } };
    mocks.api.ringSettings.mockResolvedValue(now);
    mocks.api.updateRingSettings.mockImplementation((next: unknown) => Promise.resolve(next));
    render();
    (switchFor('Do not disturb').props.onChange as (value: boolean) => void)(true);
    expect(switchFor('Do not disturb').props.value).toBe(true);
    expect(mocks.api.updateRingSettings).not.toHaveBeenCalled();
    await settle();
    expect(mocks.api.updateRingSettings).toHaveBeenCalledTimes(1);
    expect(mocks.api.updateRingSettings.mock.calls[0][0]).toMatchObject({
      dnd: true,
      quiet_hours: { enabled: false },
    });
  });

  it('puts an early change back and offers Try again when the server cannot be reached', async () => {
    mocks.saved = saved;
    mocks.api.ringSettings.mockRejectedValue(new Error('offline'));
    render();
    (switchFor('Do not disturb').props.onChange as (value: boolean) => void)(true);
    await settle();
    expect(mocks.api.updateRingSettings).not.toHaveBeenCalled();
    expect(elements(render()).some((element) => element.type === 'UnavailableRow')).toBe(true);
    expect((mocks.state[1] as { dnd: boolean }).dnd).toBe(false);
  });
});

describe('ringing for messages nobody has seen', () => {
  const LABEL = 'Ring me about an unread message after';
  const chats = () => {
    mocks.cursor = 0;
    return elements(RingSettings({ chatsAvailable: true }));
  };
  const soonRow = () => chats().find((element) => element.props.label === LABEL);
  const choices = () => {
    const sheet = chats().find((element) => element.props.title === LABEL)!;
    return elements(sheet).filter((element) => element.type === 'Choice');
  };

  it('has no row when the server does not know the setting', () => {
    mocks.saved = LOADED;
    expect(soonRow()).toBeUndefined();
    expect(switchFor('Quiet hours')).toBeDefined();
  });

  it('offers five times and saves the one picked', async () => {
    mocks.saved = { ...LOADED, soon_ring_after_s: 120 };
    mocks.api.ringSettings.mockResolvedValue(mocks.saved);
    mocks.api.updateRingSettings.mockImplementation((next: unknown) => Promise.resolve(next));
    expect(soonRow()!.props.value).toBe('2 minutes');
    (soonRow()!.props.onPress as () => void)();
    await settle();
    expect(choices().map((choice) => choice.props.label)).toEqual([
      '1 minute',
      '2 minutes',
      '5 minutes',
      '10 minutes',
      '30 minutes',
    ]);
    expect(choices().map((choice) => choice.props.selected)).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
    (choices()[3].props.onPress as () => void)();
    await settle();
    expect(mocks.api.updateRingSettings.mock.calls[0][0]).toMatchObject({
      soon_ring_after_s: 600,
      quiet_hours: { enabled: LOADED.quiet_hours.enabled, start: LOADED.quiet_hours.start },
    });
    expect(soonRow()!.props.value).toBe('10 minutes');
  });
});
