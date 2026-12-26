import type { Task } from '@twring/contracts';
import type { ReactElement } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ state: [] as unknown[], cursor: 0 }));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useState: (initial: unknown) => {
    const slot = hooks.cursor++;
    if (!(slot in hooks.state)) hooks.state[slot] = initial;
    return [hooks.state[slot], (next: unknown) => (hooks.state[slot] = next)];
  },
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
}));
vi.mock('expo-router', () => ({ router: { push: vi.fn() } }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeIn: { duration: () => 'fade' },
  useReducedMotion: () => true,
}));
vi.mock('@/api/errors', () => ({ apiErrorCopy: () => ({ message: 'No network.' }) }));
for (const name of [
  'ErrorNotice',
  'GhostButton',
  'Icon',
  'PrimaryButton',
  'Sheet',
  'TextButton',
] as const)
  vi.doMock(`@/components/${name}`, () => ({ [name]: name }));
vi.mock('@/theme/fonts', () => ({ font: { body: 'body', bodyEmphasis: 'strong' } }));
vi.mock('@/theme/tokens', () => {
  const palette = {
    accent: 'accent',
    textPrimary: 'primary',
    textSecondary: 'secondary',
    textTertiary: 'tertiary',
  };
  return {
    space: new Proxy({}, { get: () => 8 }),
    type: new Proxy({}, { get: () => ({ fontSize: 14 }) }),
    usePalette: () => palette,
    callPalette: palette,
  };
});
const shared = vi.hoisted(() => ({ tasks: [] as unknown[] }));
vi.mock('@/threads/chats', () => ({ useAgentTasks: () => shared.tasks }));
vi.mock('@/threads/tasks', () => import('../../threads/tasks'));

const { WorkBar } = await import('./WorkBar');
const { TaskRow } = await import('./TaskRow');
const { CallTasks } = await import('./CallTasks');
const { WorkSheet, WorkSheetContent } = await import('./WorkSheet');
const { CallWork, CallWorkView } = await import('../call/CallWork');

const now = new Date(2026, 11, 26, 14, 30);
const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id: `tsk_${id}`,
  agent_id: 'agt_a',
  title: `Task ${id}`,
  state: 'working',
  created_at: new Date(2026, 11, 26, 14, 5).toISOString(),
  updated_at: new Date(2026, 11, 26, 14, 5).toISOString(),
  ...extra,
});

type Props = Record<string, unknown> & { children?: unknown };
function all(node: unknown, out: ReactElement<Props>[] = []): ReactElement<Props>[] {
  if (Array.isArray(node)) {
    for (const child of node) all(child, out);
    return out;
  }
  if (!node || typeof node !== 'object' || !('props' in node)) return out;
  const element = node as ReactElement<Props>;
  out.push(element);
  all(element.props.children, out);
  return out;
}
const of = (nodes: ReactElement<Props>[], type: unknown) => nodes.filter((n) => n.type === type);
const texts = (nodes: ReactElement<Props>[]) =>
  nodes.flatMap((n) => (typeof n.props.children === 'string' ? [n.props.children] : []));
const colorOf = (nodes: ReactElement<Props>[], text: string) => {
  const style = [nodes.find((n) => n.props.children === text)?.props.style].flat(3);
  return Object.assign({}, ...style) as { color?: string };
};
const press = (nodes: ReactElement<Props>[], label: string) =>
  (nodes.find((n) => n.props.label === label)!.props.onPress as () => void)();

describe('the bar', () => {
  const bar = (tasks: Task[]) => WorkBar({ name: 'Hermes', tasks, onPress: () => undefined });

  it('is not there without tasks', () => expect(bar([])).toBeNull());

  it('says what waits, in accent only for the person', () => {
    const nodes = all(bar([task('a'), task('b', { state: 'needs_you' })]));
    expect(nodes[0].props.accessibilityLabel).toBe(
      "Hermes's work: 1 needs you, 1 working. Opens the list.",
    );
    expect(nodes[0].props.accessibilityRole).toBe('button');
    expect(colorOf(nodes, '1 needs you').color).toBe('accent');
    expect(colorOf(nodes, '1 working').color).toBe('primary');
  });

  it('is quiet when only finished work is left', () => {
    const nodes = all(bar([task('a', { state: 'done' }), task('b', { state: 'stopped' })]));
    expect(colorOf(nodes, '2 done').color).toBe('secondary');
  });
});

describe('a row', () => {
  it('draws hostile words as plain text, cut to two lines', () => {
    const title = '**bold** [tap](https://evil.example) <b>x</b>';
    const nodes = all(
      TaskRow({ task: task('a', { title, note: 'n' }), now, onPress: () => undefined }),
    );
    const words = of(nodes, 'Text').filter((n) => n.props.children === title);
    expect(words).toHaveLength(1);
    expect(words[0].props.numberOfLines).toBe(2);
    expect(nodes.find((n) => n.props.children === 'n')?.props.numberOfLines).toBe(2);
    expect(nodes[0].props.accessibilityLabel).toContain(`${title}. n. `);
  });
});

describe('the sheet', () => {
  const onAction = vi.fn();
  const onView = vi.fn();
  beforeEach(() => {
    onAction.mockClear();
    onView.mockClear();
    hooks.state = [];
    hooks.cursor = 0;
  });
  const content = (
    tasks: Task[],
    view: Parameters<typeof WorkSheetContent>[0]['view'],
    extra = {},
  ) => all(WorkSheetContent({ name: 'Hermes', tasks, now, view, onView, onAction, ...extra }));

  it('groups the rows, and a tap shows that row', () => {
    const nodes = content(
      [task('a', { state: 'done' }), task('b'), task('c', { state: 'needs_you' })],
      { step: 'list' },
    );
    expect(texts(nodes)).toEqual(['Needs you', 'Working', 'Done']);
    const rows = of(nodes, TaskRow);
    expect(rows.map((row) => (row.props.task as Task).id)).toEqual(['tsk_c', 'tsk_b', 'tsk_a']);
    (rows[0].props.onPress as () => void)();
    expect(onView).toHaveBeenCalledWith({ step: 'task', taskId: 'tsk_c', fromList: true });
  });

  it('says so when everything was removed while it was open', () => {
    expect(texts(content([], { step: 'list' }))).toEqual(['Nothing here now.']);
    // One task opened from a call's card, removed on another phone.
    expect(texts(content([task('b')], { step: 'task', taskId: 'tsk_a', fromList: false }))).toEqual(
      ['Nothing here now.'],
    );
  });

  it('has one main button, and asks before the stop message with its exact words', () => {
    const view = { step: 'task', taskId: 'tsk_a', fromList: true } as const;
    const nodes = content([task('a')], view);
    expect(of(nodes, 'PrimaryButton').map((n) => n.props.label)).toEqual(['Open in chat']);
    expect(of(nodes, 'GhostButton').map((n) => n.props.label)).toEqual(['Fix this', 'Ask to stop']);
    press(nodes, 'Ask to stop');
    expect(onAction).not.toHaveBeenCalled();
    expect(onView).toHaveBeenCalledWith({ ...view, step: 'ask_stop' });
    const confirm = content([task('a')], { ...view, step: 'ask_stop' });
    expect(texts(confirm)).toContain('Please stop this: "Task a"');
    press(confirm, 'Ask to stop');
    expect(onAction).toHaveBeenCalledWith('ask_stop', expect.objectContaining({ id: 'tsk_a' }));
  });

  const sheet = (
    tasks: Task[],
    view: Parameters<typeof WorkSheet>[0]['view'],
    extra: Partial<Parameters<typeof WorkSheet>[0]> = {},
  ) => {
    hooks.cursor = 0;
    return WorkSheet({
      name: 'Hermes',
      tasks,
      now,
      view,
      onView,
      onOpen: vi.fn(),
      onFix: vi.fn(),
      onStop: vi.fn(),
      onAskToStop: vi.fn(),
      onRemove: () => Promise.resolve(),
      ...extra,
    }) as ReactElement<Props>;
  };
  const act = (element: ReactElement<Props>, action: string, target: Task) => {
    const inner = all(element).find((n) => n.type === WorkSheetContent)!;
    (inner.props.onAction as (a: string, t: Task) => void)(action, target);
  };

  it('Stop stops the running answer to the message that asked for it', () => {
    const typed = task('a', { source: { kind: 'message', message_id: 'msg_1' } });
    const view = { step: 'task', taskId: 'tsk_a', fromList: true } as const;
    const nodes = content([typed], view, { runningMessageId: 'msg_1' });
    expect(of(nodes, 'GhostButton').map((n) => n.props.label)).toEqual(['Fix this', 'Stop']);
    const onStop = vi.fn();
    act(sheet([typed], view, { onStop }), 'stop', typed);
    expect(onStop).toHaveBeenCalledWith('msg_1');
    expect(onView).toHaveBeenLastCalledWith(undefined);
  });

  it('a failed Remove keeps the task open with the error; a good one goes back to the list', async () => {
    const done = task('a', { state: 'done' });
    const view = { step: 'task', taskId: 'tsk_a', fromList: true } as const;
    act(
      sheet([done], view, { onRemove: () => Promise.reject(new Error('offline')) }),
      'remove',
      done,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const inner = all(sheet([done], view)).find((n) => n.type === WorkSheetContent)!;
    expect(inner.props).toMatchObject({ busy: false, error: { message: 'No network.' } });
    expect(onView).not.toHaveBeenCalled();
    act(sheet([done], view), 'remove', done);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onView).toHaveBeenLastCalledWith({ step: 'list' });
  });

  it('titles each step, and falls back to the list title when the task is gone', () => {
    const ask = { step: 'ask_stop', taskId: 'tsk_a', fromList: true } as const;
    expect(sheet([task('a')], { step: 'list' }).props.title).toBe("Hermes's work");
    expect(sheet([task('a')], ask).props.title).toBe('Ask Hermes to stop this?');
    expect(sheet([], ask).props.title).toBe("Hermes's work");
    expect(sheet([], undefined).props.visible).toBe(false);
  });
});

describe('on a call', () => {
  it("lists what was written down on the call's card, or nothing at all", () => {
    expect(CallTasks({ tasks: [], now, onOpen: vi.fn() })).toBeNull();
    const onOpen = vi.fn();
    const nodes = all(CallTasks({ tasks: [task('a')], now, onOpen }));
    expect(texts(nodes)).toEqual(['Written down on this call']);
    const row = of(nodes, TaskRow)[0];
    expect(row.props.showState).toBe(true);
    (row.props.onPress as () => void)();
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'tsk_a' }));
  });

  it('names three on the call-ended screen, then how many more', () => {
    const nodes = all(
      CallWorkView({ titles: ['A', 'B', 'C', 'D', 'E'], name: 'Hermes', onOpenChat: vi.fn() }),
    );
    expect(texts(nodes)).toEqual(['Written down', 'A', 'B', 'C', 'and 2 more']);
    expect(of(nodes, 'TextButton')[0].props.label).toBe('Open chat');
    const three = all(CallWorkView({ titles: ['A', 'B', 'C'], name: 'H', onOpenChat: vi.fn() }));
    expect(texts(three)).toEqual(['Written down', 'A', 'B', 'C']);
  });

  it("appears on the call-ended screen only when that call's tasks are there", () => {
    const agent = { id: 'agt_a', name: 'Hermes' };
    shared.tasks = [task('a', { source: { kind: 'call', call_id: 'call_2' } })];
    expect(CallWork({ agent, callId: 'call_1' })).toBeNull();
    shared.tasks = [task('b', { source: { kind: 'call', call_id: 'call_1' } })];
    const view = all(CallWork({ agent, callId: 'call_1' })).find((n) => n.type === CallWorkView);
    expect(view?.props.titles).toEqual(['Task b']);
  });
});
