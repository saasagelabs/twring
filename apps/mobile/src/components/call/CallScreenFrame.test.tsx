import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Device = {
  os: 'android' | 'ios';
  statusBarHeight: number | undefined;
  insets: { top: number; bottom: number; left: number; right: number };
};
const device = vi.hoisted((): Device => ({
  os: 'android',
  statusBarHeight: 24,
  insets: { top: 24, bottom: 16, left: 0, right: 0 },
}));

vi.mock('react-native', () => ({
  View: 'View',
  Platform: {
    get OS() {
      return device.os;
    },
  },
  StatusBar: {
    get currentHeight() {
      return device.statusBarHeight;
    },
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => device.insets,
}));

import { CallScreenFrame, callFramePadding } from './CallScreenFrame';

type Padding = Record<string, number>;
type Props = { style?: Padding[]; testID?: string; children?: unknown };
const frame = () =>
  CallScreenFrame({
    children: 'call',
    style: { flex: 1 },
    horizontalPadding: 24,
  }) as ReactElement<Props>;
const padding = (element: ReactElement<Props>): Padding =>
  Object.assign({}, ...(element.props.style ?? [])) as Padding;

describe('CallScreenFrame', () => {
  beforeEach(() => {
    device.os = 'android';
    device.statusBarHeight = 24;
    device.insets = { top: 24, bottom: 16, left: 0, right: 0 };
  });

  it('pads the call screen below the status bar, so Back never sits on the clock', () => {
    const style = padding(frame());
    expect(style).toMatchObject({
      flex: 1,
      paddingTop: 24,
      paddingBottom: 16,
      paddingLeft: 24,
      paddingRight: 24,
    });
  });

  it('on Android keeps the status bar height when the safe area reports a zero top', () => {
    device.insets = { top: 0, bottom: 16, left: 0, right: 0 };
    expect(padding(frame()).paddingTop).toBe(24);
  });

  it('takes a cutout taller than the status bar, and landscape side insets', () => {
    device.insets = { top: 40, bottom: 0, left: 30, right: 12 };
    expect(padding(frame())).toMatchObject({ paddingTop: 40, paddingLeft: 54, paddingRight: 36 });
  });

  it('on iOS uses the safe area alone', () => {
    device.os = 'ios';
    device.statusBarHeight = undefined;
    device.insets = { top: 59, bottom: 34, left: 0, right: 0 };
    expect(padding(frame())).toMatchObject({ paddingTop: 59, paddingBottom: 34 });
    expect(callFramePadding({ top: 0, bottom: 0, left: 0, right: 0 }, 24).paddingTop).toBe(0);
  });
});

describe('call screens', () => {
  // The native SafeAreaView is what left the top inset at zero; both call screens use the frame.
  const app = join(__dirname, '..', '..', 'app');
  it.each(['call.tsx', join('incoming', '[inviteId].tsx')])(
    '%s is framed by CallScreenFrame',
    (file) => {
      const source = readFileSync(join(app, file), 'utf8');
      expect(source).toMatch(/<CallScreenFrame style=\{styles\.container\} horizontalPadding=/);
      expect(source).not.toMatch(/SafeAreaView/);
    },
  );
});
