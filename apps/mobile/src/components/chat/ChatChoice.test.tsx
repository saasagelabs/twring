import type { ChoiceAnswer } from '@twring/contracts';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ state: [] as unknown[], cursor: 0 }));
vi.mock('react', async (original) => ({
  ...(await original<typeof ReactModule>()),
  useState: (initial: unknown) => {
    const slot = hooks.cursor++;
    if (!(slot in hooks.state))
      hooks.state[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [hooks.state[slot], (next: unknown) => void (hooks.state[slot] = next)];
  },
  useEffect: () => undefined,
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
  TextInput: 'TextInput',
  ScrollView: 'ScrollView',
  useWindowDimensions: () => ({ height: 600 }),
}));
vi.mock('@/components/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/theme/fonts', () => ({ font: {} }));
vi.mock('@/theme/tokens', () => ({
  radius: {},
  type: new Proxy({}, { get: () => ({ fontSize: 16 }) }),
  usePalette: () => ({}),
}));

import type { ChoiceMessage } from '../../threads/choice';
import { ChatChoice } from './ChatChoice';
import { CommandMenu } from './CommandMenu';

type Props = Record<string, unknown> & {
  children?: ReactNode;
  onPress: () => void;
  onChangeText: (text: string) => void;
};
const all = (node: ReactNode): ReactElement<Props>[] =>
  Array.isArray(node)
    ? node.flatMap(all)
    : isValidElement<Props>(node)
      ? [node, ...all(node.props.children)]
      : [];

const message = {
  kind: 'choice',
  question: 'Which city?',
  options: [
    { id: 'a', label: 'Chennai' },
    { id: 'b', label: 'Pune' },
  ],
  other: true,
  status: 'pending',
  expires_at: new Date(Date.now() + 90_000).toISOString(),
} as ChoiceMessage;
const onAnswer = vi.fn<(answer: ChoiceAnswer) => Promise<unknown>>();

function draw(fields: Partial<ChoiceMessage> = {}) {
  hooks.cursor = 0;
  const tree = all(ChatChoice({ message: { ...message, ...fields }, name: 'Hermes', onAnswer }));
  const labelled = (label: string) => tree.find((e) => e.props.accessibilityLabel === label)!;
  return { tree, labelled, text: () => JSON.stringify(tree.map((e) => e.props.children)) };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
  hooks.state = [];
  onAnswer.mockReset().mockResolvedValue(undefined);
});

it('one tap sends a single choice, and a second tap meanwhile sends nothing', async () => {
  let done = () => {};
  onAnswer.mockReturnValue(new Promise<void>((resolve) => (done = resolve)));
  const pune = draw().labelled('Pune');
  expect(pune.props).toMatchObject({
    accessibilityRole: 'radio',
    accessibilityState: { checked: false },
  });
  pune.props.onPress();
  expect(draw().labelled('Pune').props).toMatchObject({
    disabled: true,
    accessibilityState: { checked: true, disabled: true },
  });
  draw().labelled('Chennai').props.onPress();
  done();
  await settle();
  expect(onAnswer.mock.calls).toEqual([[{ option_ids: ['b'] }]]);
});

it('several picks go together, only on Send', async () => {
  const several = { multiple: true as const };
  expect(draw(several).labelled('Send answer').props.disabled).toBe(true);
  for (const label of ['Pune', 'Chennai', 'Pune']) draw(several).labelled(label).props.onPress();
  draw(several).labelled('Pune').props.onPress();
  expect(onAnswer).not.toHaveBeenCalled();
  expect(draw(several).labelled('Pune').props).toMatchObject({
    accessibilityRole: 'checkbox',
    accessibilityState: { checked: true },
  });
  draw(several).labelled('Send answer').props.onPress();
  await settle();
  expect(onAnswer.mock.calls).toEqual([[{ option_ids: ['a', 'b'] }]]);
});

it('own words are typed on the card and never go with a pick', async () => {
  const several = { multiple: true as const };
  draw(several).labelled('Pune').props.onPress();
  draw(several).labelled('Something else').props.onPress();
  expect(draw(several).labelled('Send answer').props.disabled).toBe(true);
  draw(several).labelled('Your answer to Hermes').props.onChangeText('  Goa ');
  draw(several).labelled('Send answer').props.onPress();
  await settle();
  expect(onAnswer.mock.calls).toEqual([[{ option_ids: [], other: 'Goa' }]]);
  hooks.state = [];
  expect(draw({ other: undefined }).labelled('Something else')).toBeUndefined();
});

it('says that the message box works too, only where own words are taken', () => {
  const line = 'Or type your answer below.';
  expect(draw().text()).toContain(line);
  expect(draw({ other: undefined }).text()).not.toContain(line);
});

it('a failed send says so and can be tried again', async () => {
  onAnswer.mockRejectedValueOnce(new Error('offline'));
  draw().labelled('Pune').props.onPress();
  await settle();
  const again = draw();
  expect(again.tree.find((e) => e.props.accessibilityRole === 'alert')?.props.children).toBe(
    "Couldn't send. Try again.",
  );
  again.labelled('Pune').props.onPress();
  await settle();
  expect(onAnswer).toHaveBeenCalledTimes(2);
});

it.each<[Partial<ChoiceMessage>, string]>([
  [{ status: 'answered', answer: { option_ids: ['b'] } }, 'You answered: Pune'],
  [{ status: 'answered' }, 'Answered.'],
  [{ status: 'expired' }, 'This question has ended. You can still type your answer.'],
  [{ status: 'cancelled' }, 'This question was closed without an answer.'],
  [
    { expires_at: '2026-01-01T00:00:00.000Z' },
    'This question has ended. You can still type your answer.',
  ],
])('an ended question has nothing to tap: %j', (fields, line) => {
  const { tree, text } = draw(fields);
  expect(tree.filter((e) => e.type === 'Pressable' || e.type === 'TextInput')).toEqual([]);
  expect(text()).toContain(line);
  expect(tree[0].props.accessibilityLabel).toBe(`Hermes asked: Which city?. ${line}`);
});

it('every target is at least 48 high and the words can wrap', () => {
  for (const element of draw({ multiple: true }).tree.filter((e) => e.type === 'Pressable'))
    expect(Object.assign({}, ...[element.props.style].flat())).toMatchObject({ minHeight: 48 });
  expect(draw().tree.some((e) => 'numberOfLines' in e.props)).toBe(false);
});

it('a command goes into the message box, with room to write after it', () => {
  const onPick = vi.fn();
  const menu = (draft: string) =>
    CommandMenu({ commands: [{ name: 'help', description: 'Show help' }], draft, onPick });
  expect(menu('hello')).toBeNull();
  const row = all(menu('/he')).find((e) => e.type === 'Pressable')!;
  expect(row.props).toMatchObject({
    accessibilityRole: 'button',
    accessibilityLabel: '/help, Show help',
  });
  row.props.onPress();
  expect(onPick.mock.calls).toEqual([['/help ']]);
});
