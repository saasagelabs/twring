import type { ReactElement } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  openURL: vi.fn<(url: string) => Promise<void>>(),
  copy: vi.fn(() => Promise.resolve(true)),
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
  Linking: { openURL: (url: string) => mocks.openURL(url) },
  Text: 'Text',
  View: 'View',
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: mocks.copy }));
vi.mock('@/components/GhostButton', () => ({ GhostButton: 'GhostButton' }));
vi.mock('@/components/PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));
vi.mock('@/components/Sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  type: new Proxy({}, { get: () => ({}) }),
  usePalette: () => ({ textPrimary: 'p', danger: 'd' }),
}));

import { LinkSheet } from '../components/chat/LinkSheet';

type Props = Record<string, unknown> & { onPress?: () => void; label?: string; children?: unknown };
function render(url: string | undefined, onClose: () => void): ReactElement<Props> {
  mocks.cursor = 0;
  return LinkSheet({ url, onClose }) as ReactElement<Props>;
}
function all(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...all(element.props.children)];
}
function button(tree: ReactElement<Props>, label: string) {
  const found = all(tree).find((node) => node.props.label === label);
  if (!found?.props.onPress) throw new Error(`no ${label} button`);
  return found.props.onPress;
}
const texts = (tree: ReactElement<Props>) =>
  all(tree).flatMap((node) =>
    typeof node.props.children === 'string' ? [node.props.children] : [],
  );
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const FAILED = "Twring couldn't open this link. Copy it and paste it into your browser.";

describe('LinkSheet (TWRING-APP-F, 2026-12-05)', () => {
  beforeEach(() => {
    mocks.state = [];
    mocks.openURL.mockReset();
  });

  it('opens the link, then closes', async () => {
    mocks.openURL.mockResolvedValue(undefined);
    const onClose = vi.fn();
    button(render('https://twring.com', onClose), 'Open link')();
    await flush();
    expect(mocks.openURL).toHaveBeenCalledWith('https://twring.com');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a link the phone refuses keeps the sheet open and says what to do, never an unhandled error', async () => {
    mocks.openURL.mockRejectedValue(new Error('Unable to open URL'));
    const onClose = vi.fn();
    button(render('http://10.0.0.117:3001', onClose), 'Open link')();
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(texts(render('http://10.0.0.117:3001', onClose))).toContain(FAILED);
    // Copy still works from the same sheet.
    button(render('http://10.0.0.117:3001', onClose), 'Copy link')();
    expect(mocks.copy).toHaveBeenCalledWith('http://10.0.0.117:3001');
  });

  it('the failure line belongs to that link only', async () => {
    mocks.openURL.mockRejectedValue(new Error('Unable to open URL'));
    button(render('http://bad', vi.fn()), 'Open link')();
    await flush();
    expect(texts(render('https://twring.com', vi.fn()))).not.toContain(FAILED);
  });
});
