import type { ThreadMessage } from '@twring/contracts';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react', async (original) => ({
  ...(await original<typeof ReactModule>()),
  useState: (initial: unknown) => [
    typeof initial === 'function' ? (initial as () => unknown)() : initial,
    vi.fn(),
  ],
  useEffect: () => undefined,
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
}));
vi.mock('@/theme/fonts', () => ({
  font: {
    microLabel: 'micro',
    headline: 'headline',
    body: 'body',
    interMedium: 'medium',
    mono: 'mono',
  },
}));
vi.mock('@/theme/tokens', () => ({
  radius: new Proxy({}, { get: () => 0 }),
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({
    accent: '#0ff',
    surface: '#111',
    borderAccent: '#0ff',
    textPrimary: '#fff',
    textSecondary: '#aaa',
    onAccent: '#000',
    borderStrong: '#555',
    textTertiary: '#888',
    danger: '#f00',
  }),
}));

import { ApiError } from '../../api/client';
import * as Cards from './ChatApproval';

/** Renders one level down: both exports draw the same inner card component. */
function shallow(element: ReactElement): ReactElement {
  const inner = element.type as (props: unknown) => ReactElement;
  return inner(element.props);
}
const onShowAll = vi.fn();
const ChatApproval = (props: Omit<Parameters<typeof Cards.ChatApproval>[0], 'onShowAll'>) =>
  shallow(Cards.ChatApproval({ ...props, onShowAll }));
const ChatSealedApproval = (props: Parameters<typeof Cards.ChatSealedApproval>[0]) =>
  shallow(Cards.ChatSealedApproval(props));

const message = {
  kind: 'approval',
  status: 'pending',
  id: 'msg_aaaaaaaaaaaaaaaaaaaa',
  title: 'Run the report',
  description: 'Private details',
  expires_at: new Date(Date.now() + 592_000).toISOString(),
  updated_at: '2026-10-13T10:44:00.000Z',
} as Extract<ThreadMessage, { kind: 'approval' }>;

function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  return [node, ...elements((node.props as { children?: ReactNode }).children)];
}

/** What a screen reader reads as one element, outside the buttons. */
const spokenLabels = (all: ReactElement[]) =>
  all
    .map((item) => item.props as { accessible?: boolean; accessibilityLabel?: string })
    .filter((props) => props.accessible)
    .map((props) => props.accessibilityLabel);

it('shows both decisions and forwards the selected action', async () => {
  const onDecide = vi.fn(() => Promise.resolve());
  const tree = ChatApproval({ message, name: 'Hermes', onDecide });
  const all = elements(tree);
  expect(spokenLabels(all)).toEqual(['Hermes needs your OK: Run the report. Private details']);
  const buttons = all.filter(
    (item) => (item.props as { accessibilityRole?: string }).accessibilityRole === 'button',
  );
  expect(
    buttons.map((item) => (item.props as { accessibilityLabel: string }).accessibilityLabel),
  ).toEqual(['Allow Run the report', 'Deny Run the report']);
  await (buttons[0].props as { onPress: () => Promise<void> }).onPress();
  expect(onDecide).toHaveBeenCalledWith('approve');
});

it('shows an opened private approval with labelled Allow and Deny of at least 48 dp', async () => {
  const onDecide = vi.fn(() => Promise.resolve());
  const tree = ChatSealedApproval({
    title: 'Use the key to deploy',
    description: 'Production',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    answered: false,
    updatedAt: '2026-11-25T10:00:00.000Z',
    name: 'Laptop Claude',
    onDecide,
  });
  const all = elements(tree);
  expect(spokenLabels(all)).toEqual([
    'Laptop Claude needs your OK: Use the key to deploy. Production',
  ]);
  const buttons = all.filter(
    (item) => (item.props as { accessibilityRole?: string }).accessibilityRole === 'button',
  );
  expect(
    buttons.map((item) => (item.props as { accessibilityLabel: string }).accessibilityLabel),
  ).toEqual(['Allow Use the key to deploy', 'Deny Use the key to deploy']);
  for (const button of buttons) {
    const style = (button.props as { style: { minHeight?: number }[] }).style;
    expect(style[0]?.minHeight).toBeGreaterThanOrEqual(48);
  }
  await (buttons[1].props as { onPress: () => Promise<void> }).onPress();
  expect(onDecide).toHaveBeenCalledWith('deny');
});

it('shows an answered or expired private approval as one line', () => {
  const base = {
    title: 'Use the key',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    updatedAt: '2026-11-25T10:00:00.000Z',
    name: 'Laptop Claude',
    onDecide: vi.fn(),
  };
  const answered = ChatSealedApproval({ ...base, answered: true });
  expect((answered.props as { children: string }).children).toContain('Answered ·');
  const expired = ChatSealedApproval({
    ...base,
    answered: false,
    expiresAt: new Date(Date.now() - 1).toISOString(),
  });
  expect((expired.props as { children: string }).children).toBe('Expired: denied');
});

it('collapses an expired or allowed card to one line', () => {
  const onDecide = vi.fn();
  const expired = ChatApproval({
    message: { ...message, status: 'expired' },
    name: 'Hermes',
    onDecide,
  });
  expect(elements(expired)).toHaveLength(1);
  expect((expired.props as { children: string }).children).toBe('Expired: denied');
  const allowed = ChatApproval({
    message: { ...message, status: 'allowed' },
    name: 'Hermes',
    onDecide,
  });
  expect((allowed.props as { children: string }).children).toContain('Allowed ·');
});

it('writes out hidden characters on a short card too, where Allow is one tap away', () => {
  const flip = String.fromCodePoint(0x202e);
  const all = elements(
    ChatApproval({
      message: { ...message, title: `Run${flip}`, description: `rm a${flip}b` },
      name: 'Hermes',
      onDecide: vi.fn(),
    }),
  );
  expect(JSON.stringify(all)).not.toContain(flip);
  expect(spokenLabels(all)).toEqual(['Hermes needs your OK: Run⟨U+202E⟩. rm a⟨U+202E⟩b']);
});

describe('a request too long for its card', () => {
  const long = {
    ...message,
    title: 'Run a command',
    description: 'Deletes files',
    detail_chars: 900,
  };
  const pressables = (all: ReactElement[]) =>
    all.filter((item) => item.type === 'Pressable') as ReactElement<{
      accessibilityLabel: string;
      onPress: () => unknown;
    }>[];

  it('offers Show all and Deny, and no Allow anywhere', () => {
    onShowAll.mockClear();
    const onDecide = vi.fn(() => Promise.resolve());
    const all = elements(ChatApproval({ message: long, name: 'Hermes', onDecide }));
    const [show, deny, ...rest] = pressables(all);
    expect(rest).toHaveLength(0);
    expect(show.props.accessibilityLabel).toBe('Show all of Run a command');
    expect(deny.props.accessibilityLabel).toBe('Deny Run a command');
    expect(JSON.stringify(all)).not.toContain('"Allow');
    show.props.onPress();
    expect(onShowAll).toHaveBeenCalledOnce();
    expect(onDecide).not.toHaveBeenCalled();
    deny.props.onPress();
    expect(onDecide).toHaveBeenCalledExactlyOnceWith('deny');
  });

  it('keeps the buttons of every card out of the spoken block, so a screen reader reaches them', () => {
    const short = elements(ChatApproval({ message, name: 'Hermes', onDecide: vi.fn() }));
    for (const item of short.filter((one) => (one.props as { accessible?: boolean }).accessible))
      expect(pressables(elements(item))).toHaveLength(0);
    expect(pressables(short)).toHaveLength(2);
    const all = elements(ChatApproval({ message: long, name: 'Hermes', onDecide: vi.fn() }));
    expect((all[0]?.props as { accessible?: boolean }).accessible).toBeUndefined();
    const spoken = all.filter((item) => (item.props as { accessible?: boolean }).accessible);
    expect(spoken).toHaveLength(1);
    expect(spoken[0].props).toMatchObject({
      accessibilityLabel:
        'Hermes needs your OK: Run a command. Deletes files. Read it in full before you allow it.',
    });
    expect(pressables(elements(spoken[0]))).toHaveLength(0);
  });

  it('once answered is one plain line: the text is gone, so nothing offers to read it again', () => {
    for (const status of ['allowed', 'denied', 'expired'] as const) {
      const settled = { ...long, status, detail_chars: undefined };
      const all = elements(ChatApproval({ message: settled, name: 'Hermes', onDecide: vi.fn() }));
      expect(all.map((item) => item.type)).toEqual(['Text']);
      expect((all[0].props as { onPress?: unknown }).onPress).toBeUndefined();
    }
  });

  it('says to read it in full after the reason, or alone when there is none', () => {
    expect(Cards.longCardText('Deletes files.')).toBe(
      'Deletes files. Read it in full before you allow it.',
    );
    expect(Cards.longCardText(undefined)).toBe('Read it in full before you allow it.');
    expect(Cards.longCardText(`a${String.fromCodePoint(0x202e)}b`)).toContain('⟨U+202E⟩');
  });

  it('a card this phone thought was short opens the full text when the server says unread', async () => {
    onShowAll.mockClear();
    const onDecide = vi.fn(() =>
      Promise.reject(new ApiError('http', 'approval_unread', undefined, undefined, 409)),
    );
    const all = elements(ChatApproval({ message, name: 'Hermes', onDecide }));
    pressables(all)[0].props.onPress();
    await vi.waitFor(() => expect(onShowAll).toHaveBeenCalledOnce());
  });
});
