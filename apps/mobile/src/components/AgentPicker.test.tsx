import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const guide: unknown = undefined;
  return {
    setFailed: vi.fn(),
    openURL: vi.fn(() => Promise.resolve()),
    guide,
    exhausted: false,
  };
});

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [initial, mocks.setFailed],
}));
vi.mock('react-native', () => ({
  Linking: { openURL: mocks.openURL },
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
}));
vi.mock('@/agents/agent-choice', () => import('../agents/agent-choice'));
vi.mock('@/agents/connect-flow', () => ({
  ConnectStepHeader: 'ConnectStepHeader',
  useConnectFlow: () => ({ firstRun: false }),
}));
vi.mock('@/demo/demo-line', () => ({
  useDemoLine: () => mocks.guide,
  demoOff: (state: unknown) => state !== 'unknown' && !(state as { enabled: boolean }).enabled,
  demoExhausted: () => mocks.exhausted,
}));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  radius: {},
  space: {},
  type: new Proxy({}, { get: () => ({ fontSize: 0 }) }),
  usePalette: () => ({}),
}));
vi.mock('./AgentLogo', () => ({ AgentLogo: 'AgentLogo' }));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));
vi.mock('./NoticeLine', () => ({ NoticeLine: 'NoticeLine' }));
vi.mock('./Screen', () => ({ Screen: 'Screen' }));
vi.mock('./TextButton', () => ({ TextButton: 'TextButton' }));

import { AgentPicker, WhereItRuns } from './AgentPicker';

type Props = Record<string, unknown> & { children?: ReactNode; onPress?: () => void };
type El = ReactElement<Props>;
const all = (node: ReactNode): El[] =>
  Children.toArray(node).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const element = child as El;
    if (typeof element.type === 'function')
      return all((element.type as (props: Props) => ReactNode)(element.props));
    return [element, ...all(element.props.children)];
  });
const onChoose = vi.fn();
const onGuide = vi.fn();
const picker = () => all(AgentPicker({ onChoose, onGuide }));
const none = (tree: El[]) => tree.find((e) => e.type === 'TextButton')?.props.onPress?.();
const rows = (tree: El[]) => tree.filter((e) => e.type === 'Pressable');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openURL.mockResolvedValue(undefined);
  mocks.guide = { enabled: true };
  mocks.exhausted = false;
});

it('lists the agents people know, and one tap chooses', () => {
  const tree = picker();
  expect(rows(tree).map((e) => e.props.accessibilityLabel)).toEqual([
    'Claude Code',
    'Codex',
    'Hermes',
    'ChatGPT or Claude app. It can ring and message you',
    'Another agent',
  ]);
  expect(tree.filter((e) => e.type === 'AgentLogo')).toHaveLength(4);
  rows(tree)[2]?.props.onPress?.();
  expect(onChoose).toHaveBeenCalledExactlyOnceWith('hermes');
});

it('with no agent yet, calls the guide once for a double tap', () => {
  const tree = picker();
  none(tree);
  none(tree);
  expect(onGuide).toHaveBeenCalledTimes(1);
  expect(mocks.openURL).not.toHaveBeenCalled();
});

it('opens the page about agents when the guide is off or used up, and says if it cannot', async () => {
  mocks.guide = { enabled: false };
  none(picker());
  mocks.guide = { enabled: true };
  mocks.exhausted = true;
  mocks.openURL.mockRejectedValueOnce(new Error('no browser'));
  none(picker());
  expect(mocks.openURL.mock.calls).toEqual([
    ['https://twring.com/agents/'],
    ['https://twring.com/agents/'],
  ]);
  expect(onGuide).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(mocks.setFailed).toHaveBeenCalledWith(true));
});

it('says that it calls, and never calls while the guide is not known to be on', () => {
  const says = (tree: El[]) => tree.some((e) => e.props.children === 'Calls the Twring guide');
  expect(says(picker())).toBe(true);
  mocks.guide = 'unknown';
  const tree = picker();
  expect(says(tree)).toBe(false);
  none(tree);
  expect(onGuide).not.toHaveBeenCalled();
  expect(mocks.openURL).toHaveBeenCalledTimes(1);
});

it('Another agent asks where it runs', () => {
  const chosen = vi.fn();
  const tree = rows(all(WhereItRuns({ onChoose: chosen })));
  expect(tree.map((e) => e.props.accessibilityLabel)).toEqual([
    'On my computer or server',
    'It has a web address',
  ]);
  tree.forEach((row) => row.props.onPress?.());
  expect(chosen.mock.calls).toEqual([['computer'], ['online']]);
});
