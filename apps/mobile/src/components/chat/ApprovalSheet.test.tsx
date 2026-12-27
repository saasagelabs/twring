import type { ThreadMessage } from '@twring/contracts';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  state: [] as unknown[],
  cursor: 0,
  effects: [] as (() => unknown)[],
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  memo: (component: unknown) => component,
  useState: (initial: unknown) => {
    const slot = hooks.cursor++;
    if (!(slot in hooks.state))
      hooks.state[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [
      hooks.state[slot],
      (next: unknown) =>
        (hooks.state[slot] =
          typeof next === 'function' ? (next as (v: unknown) => unknown)(hooks.state[slot]) : next),
    ];
  },
  useEffect: (run: () => unknown) => void hooks.effects.push(run),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
}));
vi.mock('@/components/Sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/theme/fonts', () => ({ font: { mono: 'mono' } }));
vi.mock('@/theme/tokens', () => ({
  radius: { lg: 18, pill: 999 },
  type: new Proxy({}, { get: () => ({ fontSize: 13 }) }),
  usePalette: () => new Proxy({}, { get: (_, name) => String(name) }),
}));

import { FullApproval, type FullApprovalOptions } from '../../threads/full-approval';
import {
  ALLOW_DELAY_MS,
  ApprovalSheet,
  DRAW_STEP,
  FULL_TEXT_COPY,
  FullApprovalContent,
  FullText,
} from './ApprovalSheet';

type Props = Record<string, unknown> & { children?: ReactNode };
type El = ReactElement<Props>;
type Card = Extract<ThreadMessage, { kind: 'approval' }>;

const TEXT = '# [not a link](https://x.y)\nrm -rf /srv/old';
const card = {
  kind: 'approval',
  id: 'msg_a',
  title: 'Run a command',
  description: 'Deletes files.',
  status: 'pending',
  detail_chars: TEXT.length,
  expires_at: '2026-12-27T10:10:00.000Z',
  updated_at: '2026-12-27T10:02:00.000Z',
} as Card;

/** Draws the inner components too, so buttons are found by what a screen reader says. */
function all(node: ReactNode): El[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<Props>(child)) return [];
    if (typeof child.type === 'function')
      return [child, ...all((child.type as (props: Props) => ReactNode)(child.props))];
    return [child, ...all(child.props.children)];
  });
}
const says = (nodes: El[]) =>
  nodes.filter((n) => n.type === 'Pressable').map((n) => n.props.accessibilityLabel);
const button = (nodes: El[], label: string) =>
  nodes.find((n) => n.type === 'Pressable' && n.props.accessibilityLabel === label)!;
const shown = (nodes: El[]) => JSON.stringify(nodes.map((n) => n.props.children));

function session(more: Partial<FullApprovalOptions> = {}) {
  const decide = vi.fn<FullApprovalOptions['decide']>(() => Promise.resolve('allowed'));
  return {
    decide,
    session: new FullApproval({
      chars: TEXT.length,
      load: () => Promise.resolve(TEXT),
      decide,
      ...more,
    }),
  };
}
const onClose = vi.fn();
const draw = (props: { card?: Card; session: FullApproval }) => {
  hooks.state = [];
  hooks.cursor = 0;
  hooks.effects = [];
  return all(FullApprovalContent({ card, onClose, ...props }));
};
beforeEach(() => {
  onClose.mockClear();
  vi.useRealTimers();
});

describe('the full text', () => {
  it('has only Deny while it loads', () => {
    const s = session();
    const nodes = draw(s);
    expect(says(nodes)).toEqual(['Deny Run a command']);
    expect(shown(nodes)).toContain(FULL_TEXT_COPY.loading);
  });

  it('comes before Allow, as plain fixed-width text, with no limit on lines', async () => {
    const s = session();
    await s.session.open();
    let nodes = draw(s);
    expect(button(nodes, 'Allow Run a command').props.disabled).toBe(true);
    s.session.drawn();
    nodes = draw(s);
    const text = nodes.findIndex((n) => n.type === 'Text' && n.props.children === TEXT);
    const allow = nodes.indexOf(button(nodes, 'Allow Run a command'));
    expect(text).toBeGreaterThan(-1);
    expect(allow).toBeGreaterThan(text);
    expect(nodes[text].props.numberOfLines).toBeUndefined();
    expect(nodes[text].props.onPress).toBeUndefined();
    expect(JSON.stringify(nodes[text].props.style)).toContain('"mono"');
    expect(nodes[allow].props.disabled).toBe(false);
    for (const n of nodes.filter((e) => e.type === 'Pressable'))
      expect((n.props.style as { minHeight?: number }[])[0].minHeight).toBeGreaterThanOrEqual(48);
    (nodes[allow].props.onPress as () => void)();
    (nodes[allow].props.onPress as () => void)();
    expect(s.decide).toHaveBeenCalledExactlyOnceWith('approve');
  });

  it('a failed load says so, with Try again and Deny, and no Allow', async () => {
    const s = session({ load: () => Promise.reject(new Error('x')) });
    await s.session.open();
    const nodes = draw(s);
    expect(says(nodes)).toEqual(['Try again', 'Deny Run a command']);
    expect(shown(nodes)).toContain("Couldn't load the full request. Try again.");
  });

  it('draws a very long text step by step and reports the end only after all of it', () => {
    vi.useFakeTimers();
    const pieces = Array.from({ length: DRAW_STEP * 2 + 1 }, (_, i) => `piece ${i}`);
    const onDrawn = vi.fn();
    hooks.state = [];
    const step = () => {
      hooks.cursor = 0;
      hooks.effects = [];
      const nodes = all((FullText as unknown as (p: object) => ReactNode)({ pieces, onDrawn }));
      for (const run of hooks.effects) run();
      return nodes.filter((n) => n.type === 'Text').length;
    };
    expect(step()).toBe(DRAW_STEP);
    vi.advanceTimersByTime(ALLOW_DELAY_MS);
    expect(onDrawn).not.toHaveBeenCalled();
    expect(step()).toBe(DRAW_STEP * 2);
    vi.advanceTimersByTime(1);
    expect(step()).toBe(pieces.length);
    expect(onDrawn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(ALLOW_DELAY_MS);
    expect(onDrawn).toHaveBeenCalled();
  });
});

describe('a request settled while it is open', () => {
  it.each([
    ['denied', FULL_TEXT_COPY.answered, 'Denied · '],
    ['allowed', FULL_TEXT_COPY.answered, 'Allowed · '],
    ['expired', FULL_TEXT_COPY.over, 'Expired: denied'],
  ] as const)('%s elsewhere: says so, with no text and only Close', async (status, words, line) => {
    const s = session();
    await s.session.open();
    s.session.drawn();
    const nodes = draw({ ...s, card: { ...card, status, detail_chars: undefined } });
    expect(says(nodes)).toEqual(['Close']);
    expect(shown(nodes)).toContain(words);
    expect(shown(nodes)).toContain(line);
    expect(shown(nodes)).not.toContain('rm -rf');
    for (const run of hooks.effects) run();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes by itself when it is what this phone answered', async () => {
    const s = session();
    await s.session.open();
    s.session.drawn();
    await s.session.allow();
    const nodes = draw({ ...s, card: { ...card, status: 'allowed', detail_chars: undefined } });
    expect(nodes).toHaveLength(0);
    for (const run of hooks.effects) run();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('this phone allowed, another denied first: it shows Denied, not a silent close', async () => {
    const s = session({ decide: () => Promise.resolve('denied') });
    await s.session.open();
    s.session.drawn();
    await s.session.allow();
    const nodes = draw({ ...s, card: { ...card, status: 'denied', detail_chars: undefined } });
    expect(shown(nodes)).toContain('Denied · ');
  });
});

it('the text goes when the sheet closes: Back, swipe and tap beside it only close', async () => {
  const s = session();
  draw(s);
  const leave = hooks.effects.map((run) => run()).filter((c) => typeof c === 'function');
  await vi.waitFor(() => expect(s.session.getView().step).toBe('text'));
  for (const run of leave) (run as () => void)();
  expect(JSON.stringify(s.session)).not.toContain('rm -rf');
  const onDecide = vi.fn();
  const sheet = ApprovalSheet({ card, onLoad: vi.fn(), onDecide, onClose }) as El;
  expect(sheet.props).toMatchObject({ visible: true, swipeToClose: true, onClose });
  const closed = ApprovalSheet({ card: undefined, onLoad: vi.fn(), onDecide, onClose }) as El;
  expect(closed.props.visible).toBe(false);
  expect(closed.props.children).toBeFalsy();
  expect(onDecide).not.toHaveBeenCalled();
});
