import type { ReactElement } from 'react';
import type * as React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  os: 'ios',
  refs: [] as { current: unknown }[],
  at: 0,
  effects: [] as (() => void)[],
  choose: vi.fn(() => Promise.resolve()),
  picker: vi.fn(() => Promise.resolve()),
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof React>()),
  useRef: (initial: unknown) => (mocks.refs[mocks.at++] ??= { current: initial }),
  useEffect: (run: () => void) => void mocks.effects.push(run),
}));
vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mocks.os;
    },
  },
}));
vi.mock('@/call/session', () => ({
  audioRoutes: { choose: mocks.choose },
  useAudioRoutes: () => ({ outputs: ['speaker', 'earpiece'], current: 'speaker' }),
}));
vi.mock('@/platform/audio-route', () => ({ showAudioRoutePicker: mocks.picker }));
vi.mock('./AudioMenu', () => ({
  AudioMenu: 'AudioMenu',
  AudioMenuRows: 'AudioMenuRows',
  routeIcon: () => 'volume',
}));

import { RouteMenu } from './RouteMenu';

const onClose = vi.fn();
const onGone = vi.fn();

interface Rows {
  onChoose: (output: string) => void;
  onMore?: () => void;
}
function show(visible: boolean) {
  mocks.at = 0;
  mocks.effects = [];
  const menu = RouteMenu({ visible, layout: {} as never, onClose, onGone }) as ReactElement<{
    onDismiss: () => void;
    children: ReactElement<Rows>;
  }>;
  for (const run of mocks.effects) run();
  return { dismiss: menu.props.onDismiss, rows: menu.props.children.props };
}

beforeEach(() => {
  mocks.os = 'ios';
  mocks.refs = [];
  vi.clearAllMocks();
});

it('switches the sound and closes when an output is chosen', () => {
  const { rows } = show(true);
  rows.onChoose('earpiece');
  expect(mocks.choose).toHaveBeenCalledExactlyOnceWith('earpiece');
  expect(onClose).toHaveBeenCalledOnce();
  show(false).dismiss();
  expect(onGone).toHaveBeenCalledOnce();
  expect(mocks.picker).not.toHaveBeenCalled();
});

it("opens Apple's picker once, only after the menu has gone", async () => {
  show(true).rows.onMore?.();
  expect(onClose).toHaveBeenCalledOnce();
  expect(mocks.choose).not.toHaveBeenCalled();
  const { dismiss } = show(false);
  dismiss();
  await Promise.resolve();
  expect(mocks.choose).toHaveBeenCalledExactlyOnceWith('earpiece');
  expect(mocks.picker).toHaveBeenCalledOnce();
  expect(onGone).not.toHaveBeenCalled();
  show(true);
  show(false).dismiss();
  await Promise.resolve();
  expect(mocks.picker).toHaveBeenCalledOnce();
});

it("forgets Apple's picker when the menu is opened again first", async () => {
  show(true).rows.onMore?.();
  show(false);
  show(true);
  show(false).dismiss();
  await Promise.resolve();
  expect(mocks.picker).not.toHaveBeenCalled();
});

it('offers Bluetooth & more on iPhone only', () => {
  mocks.os = 'android';
  expect(show(true).rows.onMore).toBeUndefined();
});
