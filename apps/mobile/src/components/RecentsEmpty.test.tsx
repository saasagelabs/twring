import type { ReactElement, ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const screen = vi.hoisted(() => ({ width: 390, fontScale: 1 }));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
  useWindowDimensions: () => screen,
}));
vi.mock('@/call/warmup', () => ({ warmCall: () => undefined }));
vi.mock('@/ring/history-actions', () => import('../ring/history-actions'));
vi.mock('@/theme/tokens', () => ({
  space: { sm: 8, md: 12, lg: 16, xxl: 32 },
  type: {},
  usePalette: () => ({}),
}));
vi.mock('./Avatar', () => ({ Avatar: 'Avatar' }));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));
vi.mock('./ListRow', () => ({ ListRow: 'ListRow' }));
vi.mock('./PrimaryButton', () => ({ PrimaryButton: 'PrimaryButton' }));

import { RecentsEmpty } from './RecentsEmpty';

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function all(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (node === null || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  return [element, ...all(element.props.children)];
}
const AGENTS = [
  { id: 'a', name: 'Hermes' },
  { id: 'b', name: 'Codex' },
  { id: 'c', name: 'Claude Code' },
];
const onCall = vi.fn();
const show = (props: Partial<Parameters<typeof RecentsEmpty>[0]> = {}) =>
  all(RecentsEmpty({ agents: AGENTS, onCall, ...props }));
const words = (tree: Element[]) =>
  tree.filter((e) => e.type === 'Text').map((e) => e.props.children);

beforeEach(() => {
  Object.assign(screen, { width: 390, fontScale: 1 });
  onCall.mockClear();
});

it('a tap on a face calls that agent', () => {
  const faces = show().filter((e) => e.type === 'Pressable');
  expect(faces.map((e) => e.props.accessibilityLabel)).toEqual([
    'Call Hermes',
    'Call Codex',
    'Call Claude Code',
  ]);
  (faces[1]?.props.onPress as () => void)();
  expect(onCall).toHaveBeenCalledExactlyOnceWith(AGENTS[1]);
});

it('with nobody online it shows who is offline, and a tap opens that agent, never a call', () => {
  const onOffline = vi.fn();
  for (const fontScale of [1, 1.5]) {
    onOffline.mockClear();
    screen.fontScale = fontScale;
    const tree = show({ agents: [], offline: AGENTS, onOffline });
    expect(words(tree)).toContain('Your agents are offline');
    expect(words(tree)).toContain('Tap one to see what to do.');
    expect(tree.some((e) => e.type === 'Icon')).toBe(false);
    const faces = tree.filter((e) => e.type === 'Pressable' || e.type === 'ListRow');
    expect(faces.map((e) => e.props.accessibilityLabel)).toEqual([
      'Hermes, offline',
      'Codex, offline',
      'Claude Code, offline',
    ]);
    expect(faces[0]?.props.accessibilityHint).toBe('Opens this agent');
    (faces[0]?.props.onPress as () => void)();
    expect(onOffline).toHaveBeenCalledExactlyOnceWith(AGENTS[0]);
  }
  expect(onCall).not.toHaveBeenCalled();
});

it('says only what the list is for when there is no agent to show', () => {
  const tree = show({ agents: [] });
  expect(words(tree)).toEqual(['No recent calls', 'Your calls and missed calls show up here.']);
  expect(tree.some((e) => e.type === 'PrimaryButton')).toBe(false);
});

it('offers to connect an agent to someone with none', () => {
  const onConnect = vi.fn();
  const tree = show({ agents: [], onConnect });
  expect(words(tree)).toContain('Connect an agent to make your first call.');
  const button = tree.find((e) => e.type === 'PrimaryButton');
  expect(button?.props.label).toBe('Connect an agent');
  (button?.props.onPress as () => void)();
  expect(onConnect).toHaveBeenCalledOnce();
});

it('the faces fit a small phone', () => {
  screen.width = 320;
  const sizes = show()
    .filter((e) => e.type === 'Avatar')
    .map((e) => e.props.size as number);
  expect(3 * sizes[0] + 2 * 12).toBeLessThanOrEqual(320 - 44);
});

it('with large text each agent has its own row', () => {
  screen.fontScale = 1.5;
  const tree = show();
  expect(tree.some((e) => e.type === 'Pressable')).toBe(false);
  const rows = tree.filter((e) => e.type === 'ListRow');
  expect(rows.map((e) => e.props.title)).toEqual(['Hermes', 'Codex', 'Claude Code']);
  (rows[2]?.props.onPress as () => void)();
  expect(onCall).toHaveBeenCalledExactlyOnceWith(AGENTS[2]);
});
